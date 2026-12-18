import { create } from "zustand";
import type { ArenaRun, ArenaSide } from "@getpaseo/protocol/arena/rpc-schemas";

type WinnerPushChoice = NonNullable<ArenaRun["pushChoice"]> & { side: ArenaSide };
export const useWinnerPushChoices = create<Record<string, WinnerPushChoice>>(() => ({}));

export function offerWinnerPush(turnId: string, choice: WinnerPushChoice) {
  useWinnerPushChoices.setState({ [turnId]: choice });
}

export function dismissWinnerPush(turnId: string) {
  useWinnerPushChoices.setState(({ [turnId]: _dismissed, ...remaining }) => remaining, true);
}
