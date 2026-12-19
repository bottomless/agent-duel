import { clampToSafeRevealBoundary, isTextRevealPacingSupported } from "@/agent-stream/text-reveal";
import type { CappedAssistantMessage } from "./assistant-message-render-limit.shared";
export {
  getUtf8ByteLength,
  type CappedAssistantMessage,
} from "./assistant-message-render-limit.shared";

export const ASSISTANT_MESSAGE_RENDER_CHARACTER_LIMIT = 32_000;

export function capAssistantMessageForRender(message: string): CappedAssistantMessage {
  if (message.length <= ASSISTANT_MESSAGE_RENDER_CHARACTER_LIMIT) {
    return { text: message, capped: false };
  }

  let end = ASSISTANT_MESSAGE_RENDER_CHARACTER_LIMIT;
  if (isTextRevealPacingSupported()) {
    end = clampToSafeRevealBoundary(message, end);
  } else {
    const finalCodeUnit = message.charCodeAt(end - 1);
    if (finalCodeUnit >= 0xd800 && finalCodeUnit <= 0xdbff) {
      end -= 1;
    }
  }
  return { text: message.slice(0, end), capped: true };
}
