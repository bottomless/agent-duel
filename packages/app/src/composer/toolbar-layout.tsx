import { createContext, useContext } from "react";

// Shared by the send action and its nested controls so a narrow pane changes density together.
export const CompactComposerToolbarContext = createContext(false);

export function useCompactComposerToolbar(): boolean {
  return useContext(CompactComposerToolbarContext);
}

// True once a dictated message is on its way: who it goes to can no longer change.
export const ComposerReplyTargetLockedContext = createContext(false);

export function useComposerReplyTargetLocked(): boolean {
  return useContext(ComposerReplyTargetLockedContext);
}
