import type { AssistantMessage } from "@earendil-works/pi-ai";
import { isCodexRequestBlock } from "../session/codex-request-block.js";

/** Activation-local, owned by one parent session. Never retain provider content. */
export class CompletionGuard {
  private blocks = 0;
  private aborted = false;

  get blocked(): boolean { return this.blocks === 2; }
  get paused(): boolean { return this.aborted || this.blocked; }
  get diagnostic(): string {
    return this.blocked ? "paused after 2 consecutive Codex request blocks; use /agents recover check"
      : `clear (${this.blocks}/2 consecutive blocks)`;
  }

  // Settlement without an abort isn't evidence of success. An abort interrupts
  // a streak, but cannot release an already latched block hold.
  abort(): void {
    this.aborted = true;
    if (!this.blocked) this.blocks = 0;
  }

  turnEnded(message: AssistantMessage): void {
    if (message.stopReason === "aborted") {
      this.abort();
    } else if (message.stopReason === "stop" || message.stopReason === "toolUse") {
      this.blocks = 0;
      this.aborted = false;
    } else if (!this.blocked) {
      this.blocks = isCodexRequestBlock(message) ? this.blocks + 1 : 0;
    }
  }
}
