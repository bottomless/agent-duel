import type { Logger } from "pino";
import { z } from "zod";
import type { ArenaHostedButtonPage } from "@getpaseo/protocol/arena/rpc-schemas";
import { readArenaCredentials } from "../accounts/credentials.js";

const UrlResponseSchema = z.object({ url: z.string().url() });

/** How long one request may take. The app holds its buttons until it has an answer. */
const REQUEST_TIMEOUT_MS = 8_000;
const RETRY_DELAY_MS = 300;

interface HostedButtonRequest {
  readonly kind: "battle" | "single";
  readonly scopeId: string;
}

interface HostedButtonOptions {
  readonly logger: Pick<Logger, "warn">;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly retryDelayMs?: number;
}

type Attempt = ArenaHostedButtonPage & { readonly again?: boolean };

/**
 * Asks the control plane for the page it serves over one battle turn's or rating's buttons. A BYOK
 * daemon has no control plane and answers `none`. A request the control plane did not answer, or
 * answered with a server error, is made once more: the app has no other source for the page, and
 * without it its own buttons take the click. What still fails is `unavailable` with the reason,
 * never `none`, so the app asks again later.
 */
export async function requestHostedButtonPage(
  request: HostedButtonRequest,
  options: HostedButtonOptions,
): Promise<ArenaHostedButtonPage> {
  const credentials = readArenaCredentials()?.credentials;
  if (credentials?.mode !== "hosted") return { status: "none" };
  const execute = options.fetchImpl ?? fetch;
  const attempt = async (): Promise<Attempt> => {
    try {
      const response = await execute(`${credentials.controlPlaneUrl}/api/arena/hosted-button`, {
        method: "POST",
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${credentials.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ kind: request.kind, scopeID: request.scopeId }),
        signal: AbortSignal.timeout(options.timeoutMs ?? REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) {
        options.logger.warn({ status: response.status }, "Hosted button was refused");
        const detail = `http_${response.status}`;
        return { status: "unavailable", detail, again: response.status >= 500 };
      }
      return { status: "ready", url: UrlResponseSchema.parse(await response.json()).url };
    } catch (error) {
      options.logger.warn({ err: error }, "Hosted button is unavailable");
      const timedOut = error instanceof Error && error.name === "TimeoutError";
      return { status: "unavailable", detail: timedOut ? "timeout" : "network", again: true };
    }
  };
  let page = await attempt();
  if (page.again) {
    await new Promise((resolve) => setTimeout(resolve, options.retryDelayMs ?? RETRY_DELAY_MS));
    page = await attempt();
  }
  if (page.status !== "unavailable") return page;
  return { status: "unavailable", detail: page.detail };
}
