import type { AssistantMessage } from "@earendil-works/pi-ai";

/** The delivery hold and trace comparison use the same finalized provider error,
 * not a phrase from an internal attempt, user content, or a worker result. */
export function isCodexRequestBlock(message: AssistantMessage): boolean {
  return message.stopReason === "error"
    && message.provider === "openai-codex" && message.api === "openai-codex-responses"
    && message.errorMessage === "Codex error: Request blocked.";
}
