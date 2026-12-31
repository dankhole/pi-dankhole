import { addAbortListener } from "node:events";
import { contentText, lazyStream, PI_ATTRIBUTION, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import {
  compact, type ExtensionAPI, type ExtensionContext, type SessionBeforeCompactEvent,
  type SessionBeforeCompactResult, SettingsManager, VERSION,
} from "@earendil-works/pi-coding-agent";
import { terminalRecoveryError } from "./recovery-policy.js";
import { bestEffort, scheduleUnref } from "./stall-timing.js";

export const CHECKPOINT_MARKER = "piDankholeCodexSummaryV1";
const WS_IDLE = /^WebSocket idle timeout after [1-9]\d*ms$/;
const TRANSPORTS = new Set(["auto", "sse", "websocket", "websocket-cached"]);
const count = (value: number) => Number.isSafeInteger(value) && value >= 0 && value <= 2_147_483_647;

let nextWidget = 0;

// Pi owns both Esc and the actual retry sleep. Only repaint our dedicated row.
function retryIndicator(ctx: ExtensionContext, signal: AbortSignal) {
  const key = `pi-dankhole:compaction-retry:${++nextWidget}`;
  let cancelTick: (() => void) | undefined;
  let running: string | undefined;
  const clear = () => {
    cancelTick?.();
    cancelTick = undefined;
    if (running) bestEffort(() => ctx.ui.setWidget(key, undefined));
    running = undefined;
  };
  const listener = addAbortListener(signal, clear);
  return {
    schedule(label: string, delayMs: number) {
      clear();
      const until = performance.now() + delayMs;
      const paint = () => {
        if (signal.aborted) return;
        const remaining = until - performance.now();
        const seconds = Math.max(1, Math.ceil(remaining / 1_000));
        const text = `${label} in ${seconds}s · Esc to cancel`;
        if (bestEffort(() => ctx.hasUI && ctx.mode === "tui")) {
          running = `${label} · Esc to cancel`;
          if (seconds > 1) cancelTick = scheduleUnref(paint, Math.ceil(remaining - (seconds - 1) * 1_000));
          if (bestEffort(() => { ctx.ui.setWidget(key, [text]); return true; })) return;
          clear();
        }
        bestEffort(() => ctx.ui.notify(text, "info"));
      };
      paint();
    },
    start() {
      cancelTick?.();
      cancelTick = undefined;
      const text = running;
      if (text) bestEffort(() => ctx.ui.setWidget(key, [text]));
    },
    clear,
    dispose() { listener[Symbol.dispose](); clear(); },
  };
}

// Registry streaming resolves credentials and provider/model headers, but not the SDK's session defaults.
function requestDefaults(settings: SettingsManager): SimpleStreamOptions {
  const provider = settings.getProviderRetrySettings();
  const idle = settings.getHttpIdleTimeoutMs();
  return {
    identity: { userAgent: "detailed", version: VERSION, client: "pi-coding-agent", attribution: PI_ATTRIBUTION },
    timeoutMs: provider.timeoutMs ?? (idle === 0 ? 2_147_483_647 : idle),
    websocketConnectTimeoutMs: settings.getWebSocketConnectTimeoutMs(),
    maxRetries: provider.maxRetries, maxRetryDelayMs: provider.maxRetryDelayMs,
  };
}

function attemptTiming() {
  const start = performance.now();
  const elapsed = () => Math.round(performance.now() - start);
  let firstEventMs: number | undefined;
  let firstTextMs: number | undefined;
  let lastEventMs: number | undefined;
  const callbacks: SimpleStreamOptions = {
    onProviderStreamEvent: data => {
      lastEventMs = elapsed();
      firstEventMs ??= lastEventMs;
      if (data && typeof data === "object" && "type" in data && data.type === "response.output_text.delta"
        && "delta" in data && typeof data.delta === "string" && data.delta.length) firstTextMs ??= lastEventMs;
    },
  };
  return { callbacks, finish: () => ({ elapsedMs: elapsed(), firstEventMs, firstTextMs, lastEventMs }) };
}

/** Pi owns the history cut, both prompts, retry policy, usage and eventual checkpoint commit. */
export async function runCodexSummary(
  pi: ExtensionAPI, ctx: ExtensionContext, model: NonNullable<ExtensionContext["model"]>,
  event: SessionBeforeCompactEvent, signal: AbortSignal, record?: (metadata: object) => void,
): Promise<SessionBeforeCompactResult | undefined> {
  const { preparation, customInstructions } = event;
  const started = performance.now();
  const notify = (text: string, type: "info" | "error") => bestEffort(() => ctx.ui.notify(text, type));
  let failure = "summary_error";
  let attempt = 0;
  let stage = preparation.messagesToSummarize.length ? "history" : "turn_prefix";
  let useSse = false;
  let retried = false;
  const indicator = retryIndicator(ctx, signal);

  try {
    const settings = SettingsManager.inMemory(pi.getSettings());
    const retry = settings.getRetrySettings();
    const normalTransport = settings.getTransport();
    // These typed Pi getters can return arbitrary JSON. Leave unsupported settings
    // native *before* any summary call, log entry, or countdown interpolation.
    if (!TRANSPORTS.has(normalTransport) || typeof retry.enabled !== "boolean" || !count(retry.maxRetries)
      || !count(retry.baseDelayMs) || !count(retry.maxAgentDelayMs)) return undefined;
    const defaults = requestDefaults(settings);
    record?.({
      event: "start", reason: ["threshold", "overflow", "manual"].includes(event.reason) ? event.reason : undefined,
      tokensBefore: count(preparation.tokensBefore) ? preparation.tokensBefore : undefined,
      previousSummaryChars: typeof preparation.previousSummary === "string" ? preparation.previousSummary.length : 0,
      historyMessages: preparation.messagesToSummarize.length, prefixMessages: preparation.turnPrefixMessages.length,
      maxRetries: retry.enabled ? retry.maxRetries : 0,
    });

    const result = await compact(preparation, model, undefined, undefined, customInstructions, signal, pi.getThinkingLevel(),
      async (selected, context, options) => {
        // StreamFn requires a terminal stream even on rejection. Only synthesize one on failure;
        // forwarding a successful stream through lazyStream would re-buffer every summary delta.
        const rejected = () => lazyStream(selected, async () => { throw new Error("Summary rejected"); }, undefined, signal);
        // Pi may still enter the split-turn prefix after an aborted retry sleep.
        if (signal.aborted) return rejected();
        const transport = useSse ? "sse" : normalTransport;
        const timing = record && attemptTiming();
        const input = record && context.messages.find(message => message.role === "user");
        let httpStatus: number | undefined;
        const inputChars = input && bestEffort(() => contentText(input.content).length);
        failure = "stream_error";
        let completed = false;
        attempt++;
        try {
          const stream = ctx.modelRegistry.streamSimple(selected, context, {
            ...defaults, ...options, signal, transport, ...timing?.callbacks,
            onResponse: ({ status }) => { if (Number.isInteger(status) && status >= 100 && status < 600) httpStatus = status; },
          });
          const response = await stream.result();
          if (signal.aborted) return rejected();
          if (response.stopReason === "error") {
            const message = response.errorMessage ?? "";
            const terminal = terminalRecoveryError(message, httpStatus);
            failure = terminal ?? (WS_IDLE.test(message) ? "websocket_idle"
              : /timeout|timed out|ETIMEDOUT/i.test(message) ? "timeout" : "provider_error");
            if (terminal) return rejected();
          } else if (response.stopReason !== "stop" || !response.content.some(block => block.type === "text" && block.text.trim())
            || response.content.some(block => block.type === "toolCall")) {
            failure = response.stopReason === "aborted" ? "cancelled" : "invalid_summary";
            return rejected();
          } else {
            completed = true;
          }
          // The assistant stream's shared result promise also supplies Pi's retry classifier.
          return stream;
        } catch {
          return rejected();
        } finally {
          record?.({
            event: "attempt", stage, attempt, transport, fallback: useSse, inputChars, httpStatus, ...timing?.finish(),
            outcome: signal.aborted ? "cancelled" : completed ? "completed" : failure,
          });
          // A split compaction has independent prompts and retry budgets.
          if (completed) {
            stage = "turn_prefix";
            attempt = 0;
            useSse = false;
            failure = "summary_error";
          }
        }
      }, undefined, retry, {
        onRetryScheduled: (n, max, delayMs, message) => {
          if (signal.aborted) return;
          if (normalTransport !== "sse" && WS_IDLE.test(message)) useSse = true;
          retried = true;
          const next = useSse ? " via HTTP streaming (SSE)" : "";
          indicator.schedule(`Compaction: ${failure.replaceAll("_", " ")}; retry ${n}/${max}${next}`, delayMs);
        },
        onRetryAttemptStart: indicator.start,
        onRetryFinished: indicator.clear,
      });
    signal.throwIfAborted();
    const details = typeof result.details === "object" && result.details !== null ? result.details : {};
    record?.({ event: "end", outcome: "generated", summaryChars: result.summary.length, elapsedMs: Math.round(performance.now() - started) });
    if (retried) notify("Compaction summary generated after retry.", "info");
    return { compaction: { ...result, details: { ...details, [CHECKPOINT_MARKER]: true } } };
  } catch {
    const outcome = signal.aborted ? "cancelled" : failure;
    record?.({ event: "end", outcome, elapsedMs: Math.round(performance.now() - started) });
    if (outcome !== "cancelled") notify(`Compaction failed (${outcome.replaceAll("_", " ")}). No new summary saved.`, "error");
    else if (event.signal.aborted || !signal.aborted) notify("Compaction cancelled. No new summary saved.", "info");
    // Throwing or returning undefined would make Pi run a fresh native retry budget.
    return { cancel: true };
  } finally {
    indicator.dispose();
  }
}
