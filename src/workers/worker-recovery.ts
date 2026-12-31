import type { AgentSession, AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { createRecoveryReporter, isCodexModel, isRecoverableTransportError } from "../session/recovery-policy.js";
import { armRecoveryTransport } from "../session/recovery-transport.js";
import { bestEffort } from "../session/stall-timing.js";
import type { RecoverySettings } from "../settings/interface.js";

// One presentation-only line per live session. Never add retries to tool counts,
// the model's transcript, or the manager's completion / resume snapshots.
const activity = new WeakMap<AgentSession, string | { label: string; deadline: number }>();

export function workerRecoveryActivity(session?: AgentSession): string | undefined {
  const state = session && activity.get(session);
  if (!state || typeof state === "string") return state;
  // Sample on existing worker render ticks. Only Pi's timer starts the retry.
  const seconds = Math.max(0, Math.ceil((state.deadline - performance.now()) / 1000));
  return `${state.label} in ${seconds}s`;
}

interface Retry {
  sessionId: string;
  modelId: string;
  message: Extract<AgentSessionEvent, { type: "message_end" }>["message"];
  entryId?: string;
  omitted?: boolean;
  scheduled?: string;
  release?: () => void;
  switched?: boolean;
}

// Pi's retry settings may contain unvalidated values from a project file.
function retryLabel({ attempt, maxAttempts }: Extract<AgentSessionEvent, { type: "auto_retry_start" }>) {
  return Number.isSafeInteger(attempt) && Number.isSafeInteger(maxAttempts)
    && attempt > 0 && attempt <= maxAttempts && maxAttempts <= 999
    ? `Codex retry ${attempt}/${maxAttempts}` : "Codex retry";
}

/** Feed from the runner's per-prompt SDK subscription, even in isolated workers. */
export function observeWorkerRecovery(session: AgentSession, settings: RecoverySettings, lifetime?: AbortSignal) {
  activity.delete(session);
  const { recoverModelRequests, recoveryDiagnostics } = settings;
  if (!recoverModelRequests || lifetime?.aborted) return;

  const report = createRecoveryReporter("worker", recoveryDiagnostics);
  let retry: Retry | undefined;
  let disposed = false;

  function matchesSelection(modelId: string) {
    const model = session.model;
    return model?.id === modelId && isCodexModel(model) && session.agent.transport !== "sse";
  }

  function finish(outcome?: "completed" | "failed" | "cancelled" | "unsupported") {
    const current = retry;
    retry = undefined;
    if (current?.release) bestEffort(current.release);
    if (!current?.scheduled) return;
    if (current.switched && outcome) {
      activity.set(session, `HTTP retry ${outcome}`);
      report(outcome);
    } else if (outcome === "cancelled") {
      activity.set(session, "Codex retry cancelled");
      report(outcome);
    } else {
      activity.delete(session);
      if (outcome === "unsupported") report(outcome);
    }
  }

  function cancel() {
    disposed = true;
    finish("cancelled");
  }

  function observe(event: AgentSessionEvent) {
    switch (event.type) {
      case "agent_end":
        if (!event.willRetry) finish("failed");
        break;
      case "auto_retry_start": {
        if (!retry || retry.scheduled || !matchesSelection(retry.modelId) || !isRecoverableTransportError(event.errorMessage)) return finish();
        // Pi persists message_end after notifying subscribers. Bind the
        // scheduled retry to that exact entry, not a later boundary edit.
        const leaf = session.sessionManager.getLeafEntry();
        if (leaf?.type !== "message" || leaf.message !== retry.message) return finish();
        retry.entryId = leaf.id;
        retry.scheduled = retryLabel(event);
        const { delayMs } = event;
        activity.set(session, Number.isSafeInteger(delayMs) && delayMs >= 0 && delayMs <= 2_147_483_647
          ? { label: retry.scheduled, deadline: performance.now() + delayMs } : retry.scheduled);
        break;
      }
      case "agent_start": {
        activity.delete(session);
        const current = retry;
        if (!current?.scheduled || !current.omitted || current.release || session.sessionId !== current.sessionId || !matchesSelection(current.modelId)) return finish();
        // Pi creates a new controller for each low-level run, only after backoff.
        const signal = session.agent.signal;
        if (!signal) return finish("unsupported");
        if (signal.aborted) return finish("cancelled");
        current.release = armRecoveryTransport(session.modelRuntime, {
          sessionId: current.sessionId, modelId: current.modelId, signal,
          onSwitch() {
            if (retry !== current || disposed) return;
            current.switched = true;
            activity.set(session, `${current.scheduled} · HTTP streaming`);
            report("switch");
          },
        });
        if (!current.release) finish("unsupported");
        break;
      }
      case "message_start":
        // Steering can enter during backoff. Never change transport for a
        // request carrying a new input, or leave an arm for a later turn.
        if (event.message.role !== "assistant") {
          finish();
          activity.delete(session);
        }
        break;
      case "message_end": {
        const message = event.message;
        if (message.role !== "assistant") break;
        // Pi also emits auto_retry_end(success: true) for an aborted stream.
        const reason = message.stopReason;
        finish(reason === "aborted" ? "cancelled" : reason === "error" ? "failed" : "completed");
        // Capture the physical failure before turn_end can append new context.
        // Only auto_retry_start authorizes a switch; routing must still match.
        if (reason === "error" && isCodexModel(message) && matchesSelection(message.model) && isRecoverableTransportError(message.errorMessage)) {
          retry = { sessionId: session.sessionId, modelId: message.model, message };
        }
        break;
      }
      case "entry_appended":
        // Boundary drafts can inject context without emitting message_start.
        if (event.entry.type === "context_edit" && retry) {
          if (retry.scheduled && !retry.omitted && event.entry.targetId === retry.entryId && event.entry.replacement === null) retry.omitted = true;
          else finish();
        } else if (event.entry.type === "custom_message" || event.entry.type === "message" || event.entry.type === "compaction") finish();
        break;
      case "compaction_start":
      case "tool_execution_start":
        finish();
        activity.delete(session);
        break;
      case "auto_retry_end":
        finish(event.finalError === "Retry cancelled" ? "cancelled" : "failed");
        break;
      case "agent_settled":
        finish(event.aborted ? "cancelled" : "failed");
        break;
    }
  }

  lifetime?.addEventListener("abort", cancel, { once: true });
  return {
    observe(event: AgentSessionEvent) {
      if (disposed) return;
      try { observe(event); } catch { finish("unsupported"); }
    },
    dispose() {
      lifetime?.removeEventListener("abort", cancel);
      disposed = true;
      finish("failed");
    },
  };
}
