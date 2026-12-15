import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { useFailedFirstSendNotice } from "./failed-first-send";

/** Lives in the setup scroll area, so even a long startup error cannot cover the composer. */
export function FailedFirstSendNotice() {
  const { t } = useTranslation();
  const notice = useFailedFirstSendNotice((state) => state.notice);
  const dismiss = useFailedFirstSendNotice((state) => state.dismiss);
  if (notice === null) return null;
  return (
    <View style={styles.notice}>
      <Alert
        variant="error"
        size="sm"
        title={notice.error}
        description={notice.nextStep}
        testID="failed-first-send-notice"
      >
        <Button variant="outline" size="sm" onPress={dismiss} testID="failed-first-send-dismiss">
          {t("common.actions.dismiss")}
        </Button>
      </Alert>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  notice: { marginBottom: theme.spacing[3] },
}));
