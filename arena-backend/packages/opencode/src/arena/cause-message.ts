import { Cause } from "effect"

/**
 * What a failure says, for a record the app shows as it stands (`warmPreparation.error` under
 * "Battle couldn't start", `gitApplication.reason` under "Git application failed"): each error's
 * message, once. `Cause.pretty` adds every error's stack, Effect's span frames and a `[cause]`
 * block, so keep it for logs and diagnostic fields.
 */
export function causeMessage(cause: Cause.Cause<unknown>) {
  return Array.from(new Set(Cause.prettyErrors(cause).map((error) => error.message || error.name))).join("\n")
}
