import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { requestAccountSessionCheck, useAcceptedTermsSince } from "@/accounts/session-rejected";
import { useAccountSessionStore } from "@/accounts/session-store";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { NEW_WORKSPACE_DRAFT_KEY } from "@/stores/draft-keys";
import { useDraftStore } from "@/stores/draft-store";
import { useFailedFirstSendNotice } from "./failed-first-send";

/** Lives in the setup scroll area, so even a long startup error cannot cover the composer. */
export function FailedFirstSendNotice() {
  const notice = useFailedFirstSendNotice((state) => state.notice);
  const dismiss = useFailedFirstSendNotice((state) => state.dismiss);
  const keepDraftOnly = useFailedFirstSendNotice((state) => state.keepDraftOnly);
  const version = useFailedFirstSendNotice(({ sendAgain }) =>
    sendAgain?.draftOnlyChoices ? null : sendAgain?.draftVersion,
  );
  const willSend = useDraftStore(
    (state) => version != null && state.drafts[NEW_WORKSPACE_DRAFT_KEY]?.version === version,
  );
  const { t } = useTranslation();
  const status = useAccountSessionStore((state) => state.checkStatus);
  const sessionChanges = useAccountSessionStore((state) => state.sessionChanges);
  const accepted = useAcceptedTermsSince(notice?.terms ?? null);
  if (notice === null) return null;
  const terms = notice.terms;
  if (terms && (terms.sessionChanges !== sessionChanges || accepted || status === "current"))
    return null;
  const checking = status === "checking";
  const title = terms && status === "failed" ? t("common.errors.termsUnavailable") : notice.error;
  const afterReview = willSend ? t("common.errors.firstSendTerms") : undefined;
  const description = terms ? afterReview : notice.nextStep;
  return (
    <View style={styles.notice}>
      <Alert
        variant={terms ? "default" : "error"}
        size="sm"
        title={title}
        description={description}
        onDismiss={terms ? keepDraftOnly : dismiss}
        testID="failed-first-send-notice"
      >
        {terms ? (
          <Button
            variant="outline"
            size="sm"
            onPress={requestAccountSessionCheck}
            testID="first-send-review-terms"
            loading={checking}
            disabled={checking}
          >
            {t("common.actions.reviewTerms")}
          </Button>
        ) : null}
      </Alert>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  notice: { marginBottom: theme.spacing[3] },
}));
