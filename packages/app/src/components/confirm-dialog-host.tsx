import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import {
  ScrollView,
  Text,
  View,
  type NativeSyntheticEvent,
  type TextInputKeyPressEventData,
} from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { FormTextInput } from "@/components/ui/form-field";
import { isWeb } from "@/constants/platform";
import { useOverlayRegistration, type KeyboardInputEvent } from "@/keyboard";
import { getOverlayRoot, useGlobalOverlayLayer } from "@/lib/overlay-root";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import {
  answerConfirmDialog,
  registerConfirmDialogHost,
  selectActiveConfirmDialog,
  useConfirmDialogStore,
  type ConfirmDialogChoices,
  type ConfirmDialogRequest,
} from "@/utils/confirm-dialog";
import { PressHighlight } from "@/components/ui/press-highlight";

const EXIT_DURATION_MS = 160;

/**
 * Focuses a button once it is in the document, so Enter answers with it. A
 * destructive question starts on Cancel: Enter alone must not destroy work.
 */
function focusOnAttach(node: unknown): void {
  if (!(node instanceof HTMLElement)) return;
  node.focus();
}

/**
 * Renders the modal behind `confirmDialog`. Mount it once, at the app root.
 * It resolves its layer when it opens, so it paints above a battle, the side
 * panel, or another modal it was opened from.
 */
export function ConfirmDialogHost() {
  const active = useConfirmDialogStore(selectActiveConfirmDialog);
  // The dialog fades out after it is answered; keep its text on screen until it is gone.
  const [shown, setShown] = useState<ConfirmDialogRequest | null>(active);
  if (active !== null && active !== shown) setShown(active);

  useEffect(() => registerConfirmDialogHost(), []);

  useEffect(() => {
    if (active !== null || shown === null) return;
    const timeout = setTimeout(() => setShown(null), EXIT_DURATION_MS);
    return () => clearTimeout(timeout);
  }, [active, shown]);

  if (shown === null || !isWeb || typeof document === "undefined") return null;
  return createPortal(<ConfirmDialog request={shown} open={active !== null} />, getOverlayRoot());
}

/** Pressing the picked option again clears it, because the answer is optional. */
function ConfirmDialogChoiceRow({
  choices,
  selected,
  onChange,
}: {
  choices: ConfirmDialogChoices;
  selected: string | undefined;
  onChange: (choice: string | undefined) => void;
}) {
  return (
    <View style={styles.choices}>
      <Text style={styles.choicesLabel}>{choices.label}</Text>
      <View style={styles.choiceRow}>
        {choices.options.map((option) => (
          <ConfirmDialogChoiceButton
            key={option.id}
            id={option.id}
            label={option.label}
            selected={selected === option.id}
            onChange={onChange}
          />
        ))}
      </View>
    </View>
  );
}

function ConfirmDialogChoiceButton({
  id,
  label,
  selected,
  onChange,
}: {
  id: string;
  label: string;
  selected: boolean;
  onChange: (choice: string | undefined) => void;
}) {
  const handlePress = useCallback(
    () => onChange(selected ? undefined : id),
    [id, onChange, selected],
  );
  const accessibilityState = useMemo(() => ({ selected }), [selected]);
  return (
    <Button
      variant={selected ? "secondary" : "outline"}
      size="sm"
      accessibilityState={accessibilityState}
      onPress={handlePress}
      testID={`confirm-dialog-choice-${id}`}
    >
      {label}
    </Button>
  );
}

function ConfirmDialog({ request, open }: { request: ConfirmDialogRequest; open: boolean }) {
  const { t } = useTranslation();
  const titleId = useId();
  const messageId = useId();
  const layer = useGlobalOverlayLayer("modal", true);
  const { id, destructive } = request;
  // Held with the request it was picked for, so the next question starts with nothing picked.
  const [picked, setPicked] = useState<{ id: number; choice: string | undefined } | null>(null);
  const choice = picked?.id === id ? picked.choice : undefined;
  const handleChoiceChange = useCallback(
    (next: string | undefined) => setPicked({ id, choice: next }),
    [id],
  );
  const [typed, setTyped] = useState<{ id: number; text: string } | null>(null);
  const freeText = typed?.id === id ? typed.text : "";
  const handleFreeTextChange = useCallback((next: string) => setTyped({ id, text: next }), [id]);
  const showFreeText = Boolean(
    request.choices?.freeTextOptionId && choice === request.choices.freeTextOptionId,
  );

  const cancel = useCallback(() => answerConfirmDialog(id, false), [id]);
  const confirm = useCallback(
    () => answerConfirmDialog(id, true, choice, showFreeText ? freeText : undefined),
    [choice, freeText, id, showFreeText],
  );
  const handleKeyDown = useCallback(
    (event: KeyboardInputEvent) => {
      if (event.key !== "Escape") return false;
      event.preventDefault();
      cancel();
      return true;
    },
    [cancel],
  );
  // Belt and suspenders: the overlay's own Escape handling above should already catch this from
  // anywhere in the dialog, but a focused text field is where a key can end up consumed by the
  // field itself first, so handle it here too.
  const handleFreeTextKeyPress = useCallback(
    (event: NativeSyntheticEvent<TextInputKeyPressEventData>) => {
      if (event.nativeEvent.key !== "Escape") return;
      cancel();
    },
    [cancel],
  );
  const setScope = useOverlayRegistration({
    keys: ["Escape"],
    active: open,
    layer,
    onKeyDown: handleKeyDown,
  });

  const scrimStyle = useMemo(
    () => [
      styles.scrim,
      inlineUnistylesStyle({
        zIndex: layer,
        opacity: open ? 1 : 0,
        pointerEvents: open ? ("auto" as const) : ("none" as const),
        transitionDuration: `${EXIT_DURATION_MS}ms`,
        transitionProperty: "opacity",
        transitionTimingFunction: "ease",
      }),
    ],
    [layer, open],
  );

  return (
    <View style={scrimStyle} testID="confirm-dialog">
      <PressHighlight
        accessibilityLabel={t("common.actions.dismiss")}
        style={styles.backdrop}
        onPress={cancel}
        testID="confirm-dialog-backdrop"
      />
      <View
        ref={setScope}
        role="alertdialog"
        aria-modal
        aria-labelledby={titleId}
        aria-describedby={messageId}
        tabIndex={-1}
        style={styles.surface}
      >
        {/* A message taller than the window scrolls here, so the buttons below stay on screen. */}
        <ScrollView style={styles.bodyScroll}>
          <View style={styles.body}>
            <Text nativeID={titleId} style={styles.title} testID="confirm-dialog-title">
              {request.title}
            </Text>
            <Text nativeID={messageId} style={styles.message} testID="confirm-dialog-message">
              {request.message}
            </Text>
            {request.choices ? (
              <ConfirmDialogChoiceRow
                choices={request.choices}
                selected={choice}
                onChange={handleChoiceChange}
              />
            ) : null}
            {showFreeText ? (
              <FormTextInput
                resetKey={id}
                initialValue={freeText}
                placeholder={request.choices?.freeTextPlaceholder}
                maxLength={request.choices?.freeTextMaxLength}
                onChangeText={handleFreeTextChange}
                onKeyPress={handleFreeTextKeyPress}
                size="sm"
                style={styles.freeText}
                testID="confirm-dialog-free-text"
              />
            ) : null}
          </View>
        </ScrollView>
        {/* Keyed per request so each new question remounts its buttons and takes focus again. */}
        <View key={id} style={styles.footer}>
          {request.cancelLabel !== null && (
            <Button
              ref={destructive ? focusOnAttach : undefined}
              variant="secondary"
              size="md"
              onPress={cancel}
              testID="confirm-dialog-cancel"
            >
              {request.cancelLabel ?? t("common.actions.cancel")}
            </Button>
          )}
          <Button
            ref={destructive ? undefined : focusOnAttach}
            variant={destructive ? "destructive" : "default"}
            size="md"
            onPress={confirm}
            testID="confirm-dialog-confirm"
          >
            {request.confirmLabel ?? "Confirm"}
          </Button>
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  scrim: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: "rgba(0,0,0,0.35)",
    alignItems: "center",
    justifyContent: "center",
    padding: theme.spacing[6],
  },
  backdrop: {
    ...StyleSheet.absoluteFillObject,
  },
  // The menu surface (`menu-overlay.tsx`), so a question reads as part of the app.
  surface: {
    width: "100%",
    maxWidth: 420,
    maxHeight: "100%",
    backgroundColor: theme.colors.surface1,
    borderWidth: 1,
    borderColor: theme.colors.borderAccent,
    borderRadius: theme.borderRadius.lg,
    overflow: "hidden",
    ...theme.shadow.md,
  },
  bodyScroll: {
    flexGrow: 0,
    flexShrink: 1,
    minHeight: 0,
  },
  body: {
    gap: theme.spacing[1.5],
    padding: theme.spacing[4],
  },
  title: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
  },
  choices: {
    gap: theme.spacing[1.5],
    marginTop: theme.spacing[2],
  },
  choicesLabel: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  choiceRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: theme.spacing[1.5],
  },
  freeText: {
    marginTop: theme.spacing[1.5],
  },
  message: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    lineHeight: 20,
  },
  footer: {
    flexDirection: "row",
    justifyContent: "flex-end",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[4],
    paddingVertical: theme.spacing[3],
    borderTopWidth: 1,
    borderTopColor: theme.colors.borderAccent,
  },
}));
