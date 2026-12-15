import type { ControlPlaneFailureCode } from "@getpaseo/protocol/accounts/schemas";
import { AccountsRequestError } from "./client";

/** Who did not answer when the gate could not settle: the daemon, or the server behind it. */
export type UnreachableCause = "daemon" | ControlPlaneFailureCode;

/**
 * The daemon answers for the control plane with its own code (`routes.ts` in the server). Any HTTP
 * answer means the daemon is running, so only a request that got none blames it. Methods that came
 * back without the legal documents came from a control plane that cannot serve sign-in yet.
 */
export function unreachableCause(methods: { error: unknown; answered: boolean }): UnreachableCause {
  if (methods.error instanceof AccountsRequestError) {
    return methods.error.controlPlaneFailure ?? "control_plane_unavailable";
  }
  return methods.answered ? "control_plane_unavailable" : "daemon";
}
