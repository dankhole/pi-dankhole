import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getKeybindings, matchesKey } from "@earendil-works/pi-tui";
import { loadRecoverySettings } from "../settings/interface.js";
import { inChildSessionContext } from "../workers/child-context.js";
import { createRecoveryReporter, isCodexModel, isRecoverableTransportError } from "./recovery-policy.js";
import { armRecoveryTransport } from "./recovery-transport.js";
import { bestEffort } from "./stall-timing.js";

type Manager = ExtensionContext["sessionManager"];
interface Candidate {
  entryId: string;
  modelId: string;
  leaf?: string;
}

// Pi 1.12's extension agent_end does not expose the SDK's willRetry flag. Pi
// appends a null edit for the failed attempt *after* agent_end, before sleeping.
// Require that exact new edit on this branch, not just another agent_start (which
// could instead be a queued follow-up). Do not walk or copy the entire transcript.
function omittedForRetry(manager: Manager, candidate: Candidate): boolean {
  let entry = manager.getLeafEntry();
  let afterEnd = true;
  let omitted = false;
  // Also reject new model-visible entries appended by a boundary handler
  // between the failure and agent_end, even if no message_start was emitted.
  for (let remaining = 64; entry && remaining > 0; remaining--) {
    if (entry.id === candidate.leaf) afterEnd = false;
    if (entry.id === candidate.entryId) return !afterEnd && omitted;
    if (afterEnd && entry.type === "context_edit" && entry.targetId === candidate.entryId && entry.replacement === null) {
      omitted = true;
    } else if (entry.type !== "custom" && entry.type !== "usage") {
      return false;
    }
    entry = entry.parentId ? manager.getEntry(entry.parentId) : undefined;
  }
  return false;
}

export function registerRequestRecovery(pi: ExtensionAPI): void {
  // The worker runner has direct access to SDK retry events, even with extensions disabled.
  if (inChildSessionContext()) return;
  let stop: (() => void) | undefined;
  pi.on("session_shutdown", () => { stop?.(); stop = undefined; });
  pi.on("session_start", (_event, ctx) => {
    stop?.();
    stop = undefined;
    const settings = loadRecoverySettings();
    if (!settings.recoverModelRequests) return;
    const manager = ctx.sessionManager;
    const sessionId = manager.getSessionId();
    const report = createRecoveryReporter("chat", settings.recoveryDiagnostics);
    const current = (context: ExtensionContext) => context.sessionManager === manager && manager.getSessionId() === sessionId;
    const notify = (text: string, type: "info" | "warning" = "info") => bestEffort(() => {
      if (ctx.hasUI) ctx.ui.notify(text, type);
    });
    let candidate: Candidate | undefined;
    let release: (() => void) | undefined;
    let switched = false;
    let warned = false;

    const finish = (outcome: "completed" | "failed" | "cancelled") => {
      release?.();
      release = undefined;
      candidate = undefined;
      if (!switched) return;
      switched = false;
      report(outcome);
      notify(`Codex HTTP streaming retry ${outcome}.`, outcome === "failed" ? "warning" : "info");
    };
    const reset = () => finish("cancelled");
    // Pi does not expose retry cancellation to extensions. Queued extension
    // follow-ups can bypass settlement without counting as pending user input.
    // Observe interrupt during backoff, never consume it or cancel a run here.
    const offInput = ctx.mode === "tui" && bestEffort(() => ctx.ui.onTerminalInput(data => {
      if (candidate?.leaf && (matchesKey(data, "escape") || getKeybindings().matches(data, "app.interrupt"))) reset();
      return undefined;
    }));
    const handlers = [
      pi.on("before_agent_start", reset),
      pi.on("session_before_compact", reset),
      pi.on("session_tree", reset),
      // Changing selection does not abort an already streaming response.
      pi.on("model_select", () => { if (!switched) reset(); }),
      // Esc during native backoff can cancel just the retry. The omission
      // remains, but a settlement continuation is not the cancelled retry.
      pi.on("agent_before_settle", reset),
      pi.on("agent_settled", reset),
      pi.on("turn_end", ({ message, messageEntryId, context }, turn) => {
        if (message.role !== "assistant") return;
        finish(message.stopReason === "aborted" ? "cancelled" : message.stopReason === "error" ? "failed" : "completed");
        if (message.stopReason !== "error" || !isCodexModel(message) || !isRecoverableTransportError(message.errorMessage)) return;
        if (!context.pendingMessages.length && current(turn) && !turn.signal?.aborted && isCodexModel(turn.model) && turn.model?.id === message.model) {
          candidate = { entryId: messageEntryId, modelId: message.model };
        }
      }),
      pi.on("agent_end", (_end, end) => {
        if (!candidate || !current(end) || end.signal?.aborted) return reset();
        candidate.leaf = manager.getLeafId() ?? undefined;
      }),
      pi.on("context_with_system", (_request, request) => {
        const pending = candidate;
        candidate = undefined;
        // A follow-up queued during a cancelled sleep can force a continuation
        // before agent_before_settle or the follow-up's own message_start.
        if (!pending?.leaf || !current(request) || request.hasPendingMessages()) return;
        const { signal, model } = request;
        if (!signal || signal.aborted || model?.id !== pending.modelId || !isCodexModel(model)) return;
        if (!omittedForRetry(manager, pending)) return;
        // As in the worker runner, Pi exposes a registry facade while its SDK
        // dispatches through the underlying runtime. Never replace a provider.
        release = bestEffort(() => armRecoveryTransport(Reflect.get(request.modelRegistry, "runtime"), {
          sessionId, modelId: pending.modelId, signal,
          onSwitch() {
            switched = true;
            report("switch");
            notify("Retrying Codex via HTTP streaming (SSE). Esc to cancel.");
          },
        }));
        if (!release && !warned) {
          warned = true;
          report("unsupported");
          notify("Codex transport recovery unavailable on this host. Pi will retry normally.", "warning");
        }
      }),
    ];
    stop = () => {
      if (offInput) bestEffort(offInput);
      for (const off of handlers) off();
      reset();
    };
  });
}
