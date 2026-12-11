import type { z } from "zod";
import { WSOutboundMessageSchema, type WSOutboundMessage } from "../messages.js";

type ValidationResult =
  | { success: true; data: WSOutboundMessage }
  | { success: false; error: z.ZodError };

/** Checks a message from the daemon. Keys the schema does not name are dropped. */
export function validateWSOutboundMessage(input: unknown): ValidationResult {
  return WSOutboundMessageSchema.safeParse(input);
}
