import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { Button } from "@/components/ui/button";
import type { UnreachableCause } from "./unreachable";

const styles = StyleSheet.create((theme) => ({
  root: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: theme.spacing[6],
    backgroundColor: theme.colors.surface0,
  },
  panel: {
    width: "100%",
    maxWidth: 380,
    gap: theme.spacing[4],
    alignItems: "center",
  },
  title: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize["2xl"],
    fontWeight: theme.fontWeight.medium,
    textAlign: "center",
  },
  detail: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    textAlign: "center",
  },
}));

function copyFor(cause: UnreachableCause, endpoint: string): { title: string; detail: string } {
  if (cause === "control_plane_unreachable") {
    return {
      title: "Can't reach Agent Duel's server",
      detail:
        "Signing in needs Agent Duel's server, and this network isn't reaching it. Check your internet connection or VPN, then try again.",
    };
  }
  if (cause === "control_plane_unavailable") {
    return {
      title: "Agent Duel's server isn't answering",
      detail: "Signing in needs Agent Duel's server. Try again in a few minutes.",
    };
  }
  return {
    title: "Can't reach Agent Duel",
    detail: `${endpoint} did not answer. Check that the daemon is running, then try again.`,
  };
}

/**
 * Shown instead of sign-in when the gate cannot learn which methods there are. Opening the app here
 * would be a guess that it has no accounts at all. The daemon answers for the server behind it, so
 * the screen points at the daemon only when the daemon itself did not answer: a user sent to check
 * a healthy daemon ends it from the task manager.
 */
export function UnreachableScreen({
  cause,
  endpoint,
  onRetry,
}: {
  cause: UnreachableCause;
  endpoint: string;
  onRetry: () => void;
}) {
  const { title, detail } = copyFor(cause, endpoint);
  return (
    <View style={styles.root}>
      <View style={styles.panel}>
        <Text style={styles.title}>{title}</Text>
        <Text style={styles.detail}>{detail}</Text>
        <Button variant="secondary" onPress={onRetry} testID="accounts-retry">
          Try again
        </Button>
      </View>
    </View>
  );
}
