import type { Logger } from "pino";
import { z } from "zod";
import { readArenaCredentials } from "../accounts/credentials.js";

const UrlResponseSchema = z.object({ url: z.string().url() });

interface HostedButtonRequest {
  readonly kind: "battle" | "single";
  readonly scopeId: string;
}

interface HostedButtonOptions {
  readonly logger: Pick<Logger, "warn">;
  readonly fetchImpl?: typeof fetch;
}

/**
 * Asks the control plane for the page it serves over one battle turn's or rating's buttons. A BYOK
 * daemon has no control plane and answers null; so does a failed request, and the app's own buttons
 * take the click.
 */
export async function requestHostedButtonUrl(
  request: HostedButtonRequest,
  options: HostedButtonOptions,
): Promise<string | null> {
  const credentials = readArenaCredentials()?.credentials;
  if (credentials?.mode !== "hosted") return null;
  const execute = options.fetchImpl ?? fetch;
  try {
    const response = await execute(`${credentials.controlPlaneUrl}/api/arena/hosted-button`, {
      method: "POST",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${credentials.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ kind: request.kind, scopeID: request.scopeId }),
    });
    if (!response.ok) {
      options.logger.warn({ status: response.status }, "Hosted button was refused");
      return null;
    }
    return UrlResponseSchema.parse(await response.json()).url;
  } catch (error) {
    options.logger.warn({ err: error }, "Hosted button is unavailable");
    return null;
  }
}
