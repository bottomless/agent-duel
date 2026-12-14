import { Text } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useStore, type StoreApi } from "zustand";

export type ComposerSendErrorStore = StoreApi<string | null>;

export function ComposerSendError({ store }: { store: ComposerSendErrorStore }) {
  const message = useStore(store);
  if (!message) return null;
  return (
    <Text accessibilityRole="alert" style={styles.error}>
      {message}
    </Text>
  );
}

const styles = StyleSheet.create((theme) => ({
  error: {
    color: theme.colors.palette.red[500],
    fontSize: theme.fontSize.base,
  },
}));
