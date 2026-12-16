import { useSyncExternalStore } from "react";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import type { AccountUser, SignInMethod } from "@getpaseo/protocol/accounts/schemas";
import { getDesktopHost } from "@/desktop/host";

export interface AccountSession {
  token: string;
  user: AccountUser;
  method: SignInMethod;
}

interface AccountSessionState {
  session: AccountSession | null;
  /** The daemon refused the stored session as expired or revoked; sign-in says so. Not persisted. */
  expired: boolean;
  /** Bumped to make the account gate recheck the stored session with the control plane. */
  checkRequest: number;
  /** In-memory result of the last requested check, including the current document versions. */
  checkStatus: "idle" | "checking" | "failed" | "current";
  /**
   * Terms accepted from the terms screen since launch. A send the terms refused records it, so it
   * can go out again once the user accepts. Not persisted.
   */
  termsAcceptances: number;
  /** Bumped on every sign-in, sign-out and expiry, so a mark from one session is not read in another. */
  sessionChanges: number;
  setSession: (session: AccountSession) => void;
  updateUser: (user: AccountUser) => void;
  clearSession: () => void;
  expireSession: () => void;
  requestCheck: () => void;
  noteTermsAccepted: () => void;
}

const accountSessionStorage = {
  async getItem(name: string): Promise<string | null> {
    const desktop = getDesktopHost();
    if (!desktop) return AsyncStorage.getItem(name);
    const load = desktop.accounts?.session?.load;
    if (!load) {
      await AsyncStorage.removeItem(name);
      return null;
    }
    const stored = await load();
    if (stored !== null) return stored;

    // Move sessions written by older desktop builds out of renderer storage.
    const legacy = await AsyncStorage.getItem(name);
    if (legacy !== null && desktop.accounts?.session?.save) {
      await desktop.accounts.session.save(legacy);
    }
    await AsyncStorage.removeItem(name);
    return legacy;
  },
  async setItem(name: string, value: string): Promise<void> {
    const desktop = getDesktopHost();
    if (!desktop) {
      await AsyncStorage.setItem(name, value);
      return;
    }
    await desktop.accounts?.session?.save?.(value);
    await AsyncStorage.removeItem(name);
  },
  async removeItem(name: string): Promise<void> {
    const desktop = getDesktopHost();
    if (!desktop) {
      await AsyncStorage.removeItem(name);
      return;
    }
    await desktop.accounts?.session?.clear?.();
    await AsyncStorage.removeItem(name);
  },
};

export const useAccountSessionStore = create<AccountSessionState>()(
  persist(
    (set) => ({
      session: null,
      expired: false,
      checkRequest: 0,
      checkStatus: "idle",
      termsAcceptances: 0,
      sessionChanges: 0,
      setSession: (session) =>
        set((state) => ({
          session,
          expired: false,
          checkStatus: "idle",
          sessionChanges: state.sessionChanges + 1,
        })),
      updateUser: (user) =>
        set((state) => (state.session ? { session: { ...state.session, user } } : state)),
      clearSession: () =>
        set((state) => ({
          session: null,
          checkStatus: "idle",
          expired: false,
          sessionChanges: state.sessionChanges + 1,
        })),
      expireSession: () =>
        set((state) => ({
          session: null,
          checkStatus: "idle",
          expired: true,
          sessionChanges: state.sessionChanges + 1,
        })),
      requestCheck: () =>
        set((state) => ({ checkRequest: state.checkRequest + 1, checkStatus: "checking" })),
      noteTermsAccepted: () => set((state) => ({ termsAcceptances: state.termsAcceptances + 1 })),
    }),
    {
      name: "agent-duel-account-session",
      storage: createJSONStorage(() => accountSessionStorage),
      partialize: (state) => ({ session: state.session }),
      version: 1,
    },
  ),
);

/**
 * Hydration is read through the persist API rather than mirrored into state:
 * writing it back during rehydration re-persists the session on every launch.
 */
export function useAccountSessionHydrated(): boolean {
  return useSyncExternalStore(
    (listener) => useAccountSessionStore.persist.onFinishHydration(listener),
    () => useAccountSessionStore.persist.hasHydrated(),
    () => useAccountSessionStore.persist.hasHydrated(),
  );
}

/**
 * Read by the daemon client on every connect attempt, so it must stay a plain
 * synchronous getter rather than a hook.
 */
export function getAccountSessionToken(): string | null {
  return useAccountSessionStore.getState().session?.token ?? null;
}
