import { WinnerPushActions } from "./winner-push-actions";
import { i18n } from "@/i18n/i18next";
import { useTranslation } from "react-i18next";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Text, View, type LayoutChangeEvent } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import type { ArenaRun, ArenaSide, ArenaSnapshot } from "@getpaseo/protocol/arena/rpc-schemas";
import { PressHighlight } from "@/components/ui/press-highlight";
import { readMeasuredWidth } from "@/hooks/use-container-width";
import { announceArenaJumpToPane } from "./jump-to-pane";
import { arenaRunWaitingReason } from "./run-stats";
import {
  ArenaRunningPillButton,
  ArenaSideChoiceButton,
  ArenaBalancedChoiceGroup,
  ArenaChoiceGroup,
  ArenaPastDecision,
  arenaPastChoice,
  DiscardDecision,
  RetryDecision,
  VoteDecision,
} from "./decision-bar";
import {
  arenaDecisionPhase,
  arenaRunningWaitingSide,
  type ArenaDecisionPhase,
} from "./decision-state";
import { isArenaBattleOnScreen } from "./summary-anchor";
import { useArenaBattleActions, type ArenaBattleActions } from "./use-battle-actions";
import {
  HostedButton,
  HostedButtonFrames,
  useHostedButtonFrames,
  useHostedButtonPage,
  type HostedButtonChoice,
} from "./hosted-button";

/** Every choice the pill can offer through a hosted button, from the early pick to the vote. */
const BATTLE_CHOICES: readonly HostedButtonChoice[] = ["a", "tie", "b"];

function BattlePaneDecision({
  side,
  phase,
  actions,
}: {
  side: ArenaSide;
  phase: ArenaDecisionPhase;
  actions: ArenaBattleActions;
}) {
  const { t } = useTranslation();
  const { pending, pendingAction } = actions;
  const choose = useCallback(
    (token?: string) => {
      void actions.choose(side, token);
    },
    [actions, side],
  );
  const pickEarly = useCallback(
    (token?: string) => {
      void actions.pickEarly(side, token);
    },
    [actions, side],
  );
  const acceptFailed = useCallback(
    (token?: string) => {
      void actions.acceptFailed(side, token);
    },
    [actions, side],
  );
  const sideLabel = side.toUpperCase();
  const pendingVote = pendingAction?.kind === "vote" && pendingAction.vote === side;

  if (phase.kind === "running") {
    const canPick = side === "a" ? phase.canPickA : phase.canPickB;
    if (!canPick) return null;
    return (
      <HostedButton
        choice={side}
        label={t("arena.chooseEarly", { side: sideLabel })}
        disabled={pending}
        onVote={pickEarly}
      >
        {(own) => (
          <ArenaSideChoiceButton
            side={side}
            kind="early"
            loading={pendingVote || own.loading}
            disabled={pending}
            onPress={own.onPress}
            testID={`arena-pick-early-${side}-now`}
          />
        )}
      </HostedButton>
    );
  }

  if (phase.kind === "awaiting_stop_resolution") {
    return <BattlePaneStoppedDecision side={side} phase={phase} actions={actions} />;
  }

  if (phase.kind !== "awaiting_vote") return null;
  const canChoose = side === "a" ? phase.canChooseA : phase.canChooseB;
  if (!canChoose) {
    const canAccept = side === "a" ? phase.canAcceptA : phase.canAcceptB;
    if (!canAccept) return null;
    return (
      <HostedButton
        choice={side}
        label={t("arena.acceptSide", { side: sideLabel })}
        disabled={pending}
        onVote={acceptFailed}
      >
        {(own) => (
          <ArenaSideChoiceButton
            side={side}
            kind="accept"
            loading={pendingVote || own.loading}
            disabled={pending}
            onPress={own.onPress}
            testID={`arena-accept-failed-${side}`}
          />
        )}
      </HostedButton>
    );
  }
  return (
    <HostedButton
      choice={side}
      label={t("arena.choose", { side: sideLabel })}
      disabled={pending}
      onVote={choose}
    >
      {(own) => (
        <ArenaSideChoiceButton
          side={side}
          kind="vote"
          loading={pendingVote || own.loading}
          disabled={pending}
          onPress={own.onPress}
          testID={`arena-choose-${side}`}
        />
      )}
    </HostedButton>
  );
}

/**
 * A side after a stop, drawn as at the vote: Choose, or Accept for a side that failed, which asks
 * first because its work can be partial.
 */
function BattlePaneStoppedDecision({
  side,
  phase,
  actions,
}: {
  side: ArenaSide;
  phase: Extract<ArenaDecisionPhase, { kind: "awaiting_stop_resolution" }>;
  actions: ArenaBattleActions;
}) {
  const { t } = useTranslation();
  const { pending, pendingAction } = actions;
  const resolution = side === "a" ? "apply_a" : "apply_b";
  const canKeep = side === "a" ? phase.canKeepA : phase.canKeepB;
  const failed = side === "a" ? phase.failedA : phase.failedB;
  const choose = useCallback(
    (token?: string) => {
      void (failed
        ? actions.acceptStoppedFailed(side, token)
        : actions.resolveStop(resolution, token));
    },
    [actions, failed, resolution, side],
  );
  const disabled = pending || !canKeep;
  const resolving =
    pendingAction?.kind === "resolve_stop" && pendingAction.resolution === resolution;
  return (
    <HostedButton
      choice={side}
      label={t(failed ? "arena.acceptSide" : "arena.choose", { side: side.toUpperCase() })}
      disabled={disabled}
      onVote={choose}
    >
      {(own) => (
        <ArenaSideChoiceButton
          side={side}
          kind={failed ? "accept" : "vote"}
          loading={resolving || own.loading}
          disabled={disabled}
          onPress={own.onPress}
          testID={`arena-stopped-choose-${side}`}
        />
      )}
    </HostedButton>
  );
}

function BattleStopDecision({
  phase,
  actions,
}: {
  phase: Extract<ArenaDecisionPhase, { kind: "running" }>;
  actions: ArenaBattleActions;
}) {
  const { t } = useTranslation();
  const handleStop = useCallback(() => {
    void actions.stop();
  }, [actions]);
  // A follow-up can be waiting on a shell command. Stop can interrupt it before delivery.
  const blocked = actions.pending && actions.pendingAction?.kind !== "reply";
  return (
    <ArenaRunningPillButton
      hoverSide={null}
      label={t("arena.stop")}
      loading={actions.pendingAction?.kind === "stop"}
      disabled={blocked || !phase.canStop}
      onPress={handleStop}
      accessibilityLabel={t("arena.stopBattle")}
      testID="arena-stop-battle"
    />
  );
}

function stoppedHint(phase: Extract<ArenaDecisionPhase, { kind: "awaiting_stop_resolution" }>) {
  if (phase.failedA && phase.failedB) return i18n.t("arena.stoppedBothFailed");
  if (phase.failedA || phase.failedB) {
    return i18n.t("arena.stoppedFailedSide", { side: phase.failedA ? "A" : "B" });
  }
  return i18n.t("arena.stoppedChoose");
}

/** While the other side still works, the side that failed and that Retry continues, if any. */
function runningRetrySide(
  phase: Extract<ArenaDecisionPhase, { kind: "running" }>,
): ArenaSide | null {
  if (!phase.canRetry) return null;
  if (phase.a.run?.runState === "error") return "a";
  if (phase.b.run?.runState === "error") return "b";
  return null;
}

/** The line above the pill that says why the usual choices changed, if they did. */
function decisionHint(phase: ArenaDecisionPhase): string | null {
  // While running, the line names only a failure that Retry beside it can continue, or the program
  // a save waits for, which needs no button: closing it is enough.
  if (phase.kind === "running") {
    const failed = runningRetrySide(phase);
    if (failed) return i18n.t("arena.sideFailed", { side: failed.toUpperCase() });
    const held = phase.a.run?.waitingForFile ?? phase.b.run?.waitingForFile;
    return held ? i18n.t("arena.savesWhenClosed", { program: held.program }) : null;
  }
  if (phase.kind === "awaiting_stop_resolution") return stoppedHint(phase);
  if (phase.kind !== "awaiting_vote") return null;
  if (phase.canResume) return i18n.t("arena.closedBattle");
  if (phase.failedSide) {
    const side = phase.failedSide.toUpperCase();
    const canAccept = phase.failedSide === "a" ? phase.canAcceptA : phase.canAcceptB;
    if (canAccept) return i18n.t("arena.failedSideAccept", { side });
    return i18n.t("arena.failedSide", { side, other: phase.failedSide === "a" ? "B" : "A" });
  }
  if (!phase.bothFailed) return null;
  if (phase.canAcceptA || phase.canAcceptB) return i18n.t("arena.bothFailedAccept");
  return phase.canRetry ? i18n.t("arena.bothFailedRetry") : i18n.t("arena.bothFailed");
}

/**
 * The choices are empty only at a vote with no side to take, a Choose or an Accept in a failed
 * side's place; then the failure line's Discard is the only choice and the middle stays empty.
 */
function pillHasChoice(phase: ArenaDecisionPhase): boolean {
  if (phase.kind !== "awaiting_vote" || phase.canResume) return true;
  return phase.canChooseA || phase.canChooseB || phase.canAcceptA || phase.canAcceptB;
}

/**
 * At the vote Discard sits at the end of the line that says a side failed rather than among the
 * vote's choices, so it shows only when that line explains why the battle can be thrown away.
 * After a stop or a restart it stays among the choices. Retry sits on the same line, before
 * Discard, wherever a failure can go on, also while the other side still works; after a restart
 * it is among the choices instead.
 */
function DecisionHintRow({
  phase,
  actions,
}: {
  phase: ArenaDecisionPhase;
  actions: ArenaBattleActions;
}) {
  const hint = decisionHint(phase);
  if (!hint) return null;
  const atVote = phase.kind === "awaiting_vote" && !phase.canResume;
  const discard = atVote && phase.canDiscard;
  const lineRetry = atVote || phase.kind === "awaiting_stop_resolution" || phase.kind === "running";
  const retry = lineRetry && phase.canRetry;
  return (
    <View style={styles.hintRow}>
      <Text style={styles.hint}>{hint}</Text>
      {retry ? <RetryDecision actions={actions} placement="hint" /> : null}
      {discard ? <DiscardDecision actions={actions} placement="hint" /> : null}
    </View>
  );
}

/** Whether the decision row shows for this snapshot: a battle on screen with a choice to make. */
export function arenaDecisionRowVisible(snapshot: ArenaSnapshot): boolean {
  const phase = arenaDecisionPhase(snapshot);
  const showChoices =
    phase.kind === "running" ||
    phase.kind === "awaiting_vote" ||
    phase.kind === "awaiting_stop_resolution";
  return isArenaBattleOnScreen(snapshot) && showChoices;
}

// The states of a battle that has agents to choose between and no decision yet.
const UNDECIDED_STATES: ReadonlySet<string> = new Set([
  "running",
  "finalizing",
  "awaiting_vote",
  "stopping",
  "awaiting_stop_resolution",
  "finalization_failed",
  "interrupted_recovery",
]);

/**
 * The turn whose hosted buttons the pill may show, from the battle's first running moment until its
 * decision. It holds through the states that show no button: a battle passes through finishing on
 * its way to the vote, and through stopping on its way to the choice after a stop, and pages
 * dropped there would load again when the buttons show.
 */
export function arenaHostedButtonScope(snapshot: ArenaSnapshot): string | undefined {
  const turn = snapshot.turn;
  if (!turn || turn.resolution !== undefined || !isArenaBattleOnScreen(snapshot)) return undefined;
  return UNDECIDED_STATES.has(turn.state) ? turn.id : undefined;
}

/** How long a just-decided battle's result stays in the pill at least. */
export const ARENA_DECIDED_HOLD_MS = 5000;

/**
 * The battle just decided in front of the user, while its result holds in the pill: from the
 * moment a turn the pill showed choices for gets its resolution, through its application, and for
 * at least `ARENA_DECIDED_HOLD_MS`. The vote is when the models are revealed, and the pill is where
 * the eye already is, so it names them there before the chat moves on. A chat opened on a decided
 * battle holds nothing: only a decision seen being made does.
 */
function useDecidedHold(snapshot: ArenaSnapshot, live: boolean): ArenaSnapshot["turn"] | null {
  const turn = snapshot.turn;
  const turnId = turn?.id ?? null;
  const resolved = turn?.resolution !== undefined;
  const [liveTurnId, setLiveTurnId] = useState<string | null>(null);
  const [decidedTurnId, setDecidedTurnId] = useState<string | null>(null);
  const [expiredTurnId, setExpiredTurnId] = useState<string | null>(null);
  useEffect(() => {
    if (live && turnId) setLiveTurnId(turnId);
  }, [live, turnId]);
  useEffect(() => {
    if (!live && resolved && turnId !== null && turnId === liveTurnId) setDecidedTurnId(turnId);
  }, [live, liveTurnId, resolved, turnId]);
  useEffect(() => {
    if (decidedTurnId === null) return;
    const timer = setTimeout(() => setExpiredTurnId(decidedTurnId), ARENA_DECIDED_HOLD_MS);
    return () => clearTimeout(timer);
  }, [decidedTurnId]);
  // Decided this render, before the effect above records it: waiting for the effect left one
  // frame with no pill between the vote's row and its result.
  const decidedNow = !live && resolved && turnId !== null && turnId === liveTurnId;
  if (!turn || !resolved || (turnId !== decidedTurnId && !decidedNow)) return null;
  const applying = isArenaBattleOnScreen(snapshot);
  return applying || expiredTurnId !== turnId ? turn : null;
}

/** The decision just made, with the revealed models in place of Agent A and B. */
function DecidedChoice({ turn }: { turn: NonNullable<ArenaSnapshot["turn"]> }) {
  const choice = arenaPastChoice(turn);
  if (!choice) return null;
  return (
    <ArenaPastDecision
      kind={choice.kind}
      chosen={choice.chosen}
      identities={turn.identities}
      reveal
    />
  );
}

/** The choices themselves, centred between the two answers. */
function DecisionChoices({
  phase,
  actions,
}: {
  phase: ArenaDecisionPhase;
  actions: ArenaBattleActions;
}) {
  if (phase.kind === "running") {
    // Stop alone is an action, not a choice between the sides, so it stays a plain button.
    return (
      <View style={styles.choices} testID="arena-battle-choice-row">
        <BattleStopDecision phase={phase} actions={actions} />
      </View>
    );
  }
  const stopped = phase.kind === "awaiting_stop_resolution";
  const interrupted = phase.kind === "awaiting_vote" && phase.canResume;
  if (interrupted) {
    return (
      <ArenaChoiceGroup testID="arena-battle-choice-row">
        {phase.canRetry ? <RetryDecision actions={actions} placement="pill" /> : null}
        <DiscardDecision actions={actions} />
      </ArenaChoiceGroup>
    );
  }
  // A failed side shows Accept in its Choose's place, or nothing if its result was not saved. Its
  // Retry is the battle's, on the failure line above.
  const sideA = <BattlePaneDecision side="a" phase={phase} actions={actions} />;
  const sideB = <BattlePaneDecision side="b" phase={phase} actions={actions} />;
  let middle: ReactNode = null;
  if (phase.kind === "awaiting_vote" && phase.canTie) {
    middle = <VoteDecision actions={actions} />;
  }
  if (stopped) middle = <DiscardDecision actions={actions} />;
  // With a middle choice the sides share a width, so Tie sits at the exact centre and stays there
  // when the decision just made puts the models' names in the sides' places.
  if (middle) {
    return (
      <ArenaBalancedChoiceGroup testID="arena-battle-choice-row">
        {sideA}
        {middle}
        {sideB}
      </ArenaBalancedChoiceGroup>
    );
  }
  return (
    <ArenaChoiceGroup testID="arena-battle-choice-row">
      {sideA}
      {sideB}
    </ArenaChoiceGroup>
  );
}

/** What a side waits for, or that it works, named so the pill reads the same as the pane. */
function workingStatusLabel(
  waiting: "question" | "permission" | "save" | null,
  side: string,
): string {
  if (waiting === "save") return i18n.t("arena.agentWaitingToSave", { side });
  if (waiting === "question") return i18n.t("arena.agentWaitingAnswer", { side });
  if (waiting === "permission") return i18n.t("arena.agentWaitingPermission", { side });
  return i18n.t("arena.agentWaiting", { side });
}

/**
 * A side still working, named in its own place in the row with its colour. A side blocked on a
 * question or permission reads at full strength instead, and presses bring its pane's
 * question or permission card into view.
 */
function WorkingStatus({
  side,
  run,
  turnId,
}: {
  side: ArenaSide;
  run: ArenaRun | undefined;
  turnId: string | undefined;
}) {
  const { t } = useTranslation();
  const waiting = run ? arenaRunWaitingReason(run) : null;
  const sideLabel = side.toUpperCase();
  const handlePress = useCallback(() => {
    if (turnId) announceArenaJumpToPane(turnId, side);
  }, [side, turnId]);
  if (!waiting) {
    return (
      <View style={styles.working} testID={`arena-working-${side}`}>
        <View style={[styles.workingDot, side === "a" ? styles.workingDotA : styles.workingDotB]} />
        <Text style={styles.workingText}>
          {workingStatusLabel(run?.waitingForFile ? "save" : null, sideLabel)}
        </Text>
      </View>
    );
  }
  return (
    <PressHighlight
      style={styles.working}
      onPress={handlePress}
      testID={`arena-working-${side}`}
      accessibilityRole="button"
      accessibilityLabel={t(
        waiting === "question" ? "arena.agentWaitingAnswer" : "arena.agentWaitingPermission",
        { side: sideLabel },
      )}
    >
      <View style={[styles.workingDot, styles.workingDotWaiting]} />
      <Text style={styles.workingTextWaiting}>{workingStatusLabel(waiting, sideLabel)}</Text>
    </PressHighlight>
  );
}

/** Stop between the two sides, with the row's frame, gaps and the pill's padding. */
const RUNNING_MIDDLE_ROOM = 160;
/** Room for a side's Choose early. */
const RUNNING_SIDE_MIN_WIDTH = 160;

/**
 * How wide a side's place may get while the battle runs: half of what the chat leaves beside Stop,
 * so a waiting side's longer status stays on one line where there is room and wraps where not.
 */
export function runningSideMaxWidth(pillWidth: number | null): number {
  if (pillWidth === null) return Number.MAX_SAFE_INTEGER;
  return Math.max(RUNNING_SIDE_MIN_WIDTH, Math.floor((pillWidth - RUNNING_MIDDLE_ROOM) / 2));
}

/**
 * Once one side has finished, the row is one control, built like the vote's (`ArenaChoiceGroup`):
 * each side's place holds what applies to it, its Choose early once it has finished, its status
 * while it works, with Stop between them at the exact centre. The status is the group's quiet part, as Tie is at the
 * vote, so the running row and the vote read as one control in two states. A failed side has no
 * Choose early, so while the other works Stop stands alone and Retry is on the failure line above.
 */
function RunningSides({
  phase,
  actions,
  turnId,
  pillWidth,
}: {
  phase: Extract<ArenaDecisionPhase, { kind: "running" }>;
  actions: ArenaBattleActions;
  turnId: string | undefined;
  pillWidth: number | null;
}) {
  const waiting = arenaRunningWaitingSide(phase);
  const slot = (side: ArenaSide) => {
    const canPick = side === "a" ? phase.canPickA : phase.canPickB;
    if (canPick) return <BattlePaneDecision side={side} phase={phase} actions={actions} />;
    const run = side === "a" ? phase.a.run : phase.b.run;
    return waiting === side ? <WorkingStatus side={side} run={run} turnId={turnId} /> : null;
  };
  // The sides share a width, so Stop sits at the exact centre, where Tie will be at the vote.
  return (
    <ArenaBalancedChoiceGroup
      testID="arena-battle-choice-row"
      sideMaxWidth={runningSideMaxWidth(pillWidth)}
    >
      {slot("a")}
      <BattleStopDecision phase={phase} actions={actions} />
      {slot("b")}
    </ArenaBalancedChoiceGroup>
  );
}

/** The running sides once one has finished, otherwise the choices if there are any to make. */
function DecisionRow({
  phase,
  actions,
  turnId,
  pillWidth,
}: {
  phase: ArenaDecisionPhase;
  actions: ArenaBattleActions;
  turnId: string | undefined;
  pillWidth: number | null;
}) {
  if (phase.kind === "running" && (phase.canPickA || phase.canPickB)) {
    return <RunningSides phase={phase} actions={actions} turnId={turnId} pillWidth={pillWidth} />;
  }
  if (!pillHasChoice(phase)) return null;
  return <DecisionChoices phase={phase} actions={actions} />;
}

/**
 * The battle's decision, fixed above the composer over the end of the transcript, which scrolls
 * behind it: the choices centred between the two answers. The area around them is transparent and
 * click-through, so the answers stay readable and reachable under it.
 */
export function ArenaDecisionPill({
  serverId,
  agentId,
  snapshot,
  onHeightChange,
}: {
  serverId: string;
  agentId: string;
  snapshot: ArenaSnapshot;
  onHeightChange: (height: number) => void;
}) {
  useTranslation();
  const actions = useArenaBattleActions(serverId, agentId, snapshot.turn);
  const phase = arenaDecisionPhase(snapshot);
  const live = arenaDecisionRowVisible(snapshot);
  const decided = useDecidedHold(snapshot, live);
  const result = [snapshot.turn, ...snapshot.history.toReversed()].find(
    (item) => item?.state === "complete" && item.appliedSide && item.gitApplication?.publishOffer,
  );
  const offer = result?.gitApplication?.publishOffer;
  const visible = Boolean(offer || live || decided);
  // An early pick, the vote and the choice after a stop all use the hosted buttons. Their pages
  // load while the agents work.
  const hostedScope = arenaHostedButtonScope(snapshot);
  const hostedPage = useHostedButtonPage(serverId, "battle", hostedScope);
  const hostedFrames = useHostedButtonFrames(hostedScope, hostedPage, BATTLE_CHOICES);
  const [pillWidth, setPillWidth] = useState<number | null>(null);
  const handleLayout = useCallback(
    (event: LayoutChangeEvent) => {
      onHeightChange(event.nativeEvent.layout.height);
      // A hidden chat measures 0, which is not its width.
      const width = readMeasuredWidth(event);
      if (width !== null) setPillWidth(width);
    },
    [onHeightChange],
  );
  useEffect(() => {
    if (!visible) onHeightChange(0);
    return () => onHeightChange(0);
  }, [onHeightChange, visible]);
  if (!visible) return null;

  let content: ReactNode;
  if (offer && result?.appliedSide) {
    content = (
      <WinnerPushActions
        key={result.id}
        serverId={serverId}
        agentId={agentId}
        item={result}
        choice={offer}
        side={result.appliedSide}
      />
    );
  } else if (decided && !live) {
    content = <DecidedChoice turn={decided} />;
  } else {
    content = (
      <HostedButtonFrames frames={hostedFrames}>
        <DecisionHintRow phase={phase} actions={actions} />
        {/* A hosted button can finish a click after a reply or Retry replaced the results. The
              pages outlast the row, and a new row's buttons do not take a click made on the old
              one's. */}
        <DecisionRow
          key={`${snapshot.turn?.id}:${snapshot.turn?.decisionRevision ?? 0}`}
          phase={phase}
          actions={actions}
          turnId={snapshot.turn?.id}
          pillWidth={pillWidth}
        />
      </HostedButtonFrames>
    );
  }

  return (
    <View
      style={styles.container}
      onLayout={handleLayout}
      pointerEvents="box-none"
      testID="arena-decision-pill"
    >
      {content}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  // Above the composer, over the end of the transcript, which scrolls behind it.
  container: {
    position: "absolute",
    bottom: "100%",
    left: 0,
    right: 0,
    backgroundColor: "transparent",
    alignItems: "center",
    paddingHorizontal: theme.spacing[2],
    paddingTop: theme.spacing[2],
    paddingBottom: theme.spacing[2],
    gap: theme.spacing[2],
  },
  choices: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  hintRow: {
    maxWidth: "100%",
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "center",
    columnGap: theme.spacing[2],
  },
  hint: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    textAlign: "center",
  },
  // The group's quiet part, on the group's own fill, as Tie is at the vote.
  working: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
  },
  // The side's colour, as on its pane's rule and its Choose button.
  workingDot: {
    width: 7,
    height: 7,
    borderRadius: theme.borderRadius.full,
  },
  workingDotA: {
    backgroundColor: theme.colors.statusDotRunning,
  },
  workingDotB: {
    backgroundColor: theme.colors.statusDotWarning,
  },
  workingText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
  // A side stopped for the user reads at full strength. Amber would name Agent B.
  workingDotWaiting: {
    backgroundColor: theme.colors.foreground,
  },
  workingTextWaiting: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
  },
}));
