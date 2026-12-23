import { randomUUID } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import type { StopReason } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { inChildSessionContext } from "../workers/child-context.js";
import { loadSettings } from "../workers/settings.js";

/** Shared by the main session and the worker runner. */
export const MODEL_STALL_EVENT = "pi-dankhole:model-stall";
export const MODEL_CALL_ENTRY = "pi-dankhole:model-call";
const DEFAULT_STALL_WARNING_SECONDS = 120;

export type StallPhase = "first_output" | "streaming";
export type StallTarget = { scope: "main" } | { scope: "worker"; agentId: string; description: string };
export interface StallState { silentSince: number; phase: StallPhase; thinking?: boolean }

export interface ModelStallEvent {
  version: 1;
  stallId: string;
  scope: "main" | "worker";
  agentId?: string;
  state: "stalled" | "recovered" | "ended";
  phase: StallPhase;
  silentSince: number;
  thresholdMs: number;
  thinking?: boolean;
  provider?: string;
  model?: string;
}

/** Structural subset of extension and AgentSession events, plus request readiness. */
export interface StallSourceEvent {
  type: string;
  message?: unknown;
  assistantMessageEvent?: { type: string };
  signal?: AbortSignal;
}

export interface StallObserver {
  observe(event: StallSourceEvent): void;
  /** The run is over (or was abandoned). Emits `ended` if stalled. Idempotent. */
  dispose(): void;
}

export interface WatchOptions {
  model?: () => { provider: string; id: string } | undefined;
  onChange?: (stall: StallState | undefined) => void;
}

export interface StallMonitor {
  watch(target: StallTarget, options?: WatchOptions): StallObserver;
}

export interface ModelCallEntry {
  scope: StallTarget["scope"];
  agentId?: string;
  provider?: string;
  model?: string;
  startedAt: number;
  firstOutputAt?: number;
  longestGapMs: number;
  durationMs: number;
  stopReason?: StopReason;
  stalled: boolean;
  responseId?: string;
}

export interface StallMonitorDeps {
  emit(event: ModelStallEvent): void;
  status(text: string | undefined): void;
  log(entry: ModelCallEntry): void;
}

const DIAGNOSTIC_GAP_MS = 30_000;
const stopReasons: ReadonlySet<unknown> = new Set<StopReason>(["pending", "stop", "length", "toolUse", "error", "aborted", "deferred"]);

function assistantMetadata(message: unknown) {
  if (!message || typeof message !== "object" || !("role" in message) || message.role !== "assistant") return;
  const { provider, model, stopReason, responseId } = message as Record<string, unknown>;
  return {
    provider: typeof provider === "string" ? provider : undefined,
    model: typeof model === "string" ? model : undefined,
    stopReason: stopReasons.has(stopReason) ? stopReason as StopReason : undefined,
    responseId: typeof responseId === "string" ? responseId : undefined,
  };
}

type AssistantMetadata = NonNullable<ReturnType<typeof assistantMetadata>>;

type Call = {
  startedAt: number;
  firstOutputAt?: number;
  silentSince: number;
  longestGapMs: number;
  provider?: string;
  model?: string;
  responseId?: string;
  stalled: boolean;
  thinking?: boolean;
};

/** Diagnostics and presentation must not interfere with a turn. */
function bestEffort<T>(callback: () => T): T | undefined {
  try { return callback(); } catch { return undefined; }
}

function scheduleUnref(callback: () => void, delayMs: number): () => void {
  const timeout = setTimeout(callback, delayMs);
  timeout.unref();
  return () => clearTimeout(timeout);
}

export function stallElapsed(silentSince: number) {
  const elapsed = Math.max(0, Date.now() - silentSince);
  const unit = elapsed < 60_000 ? 1_000 : 60_000;
  return { label: `${Math.floor(elapsed / unit)}${unit === 1_000 ? "s" : "m"}`, nextTickMs: unit - elapsed % unit };
}

export function createStallMonitor({ emit, status, log }: StallMonitorDeps, seconds = DEFAULT_STALL_WARNING_SECONDS) {
  let thresholdMs = seconds * 1_000;
  const observers = new Set<StallObserver>();
  const stalled = new Map<string, { event: ModelStallEvent; target: StallTarget }>();
  let cancelStatusTick: (() => void) | undefined;
  let lastStatus: string | undefined;
  const pendingEvents: ModelStallEvent[] = [];

  function publish(event: ModelStallEvent) {
    pendingEvents.push(event);
    if (pendingEvents.length > 1) return;
    // A subscriber can synchronously abort. Deliver the current event to all
    // subscribers before publishing its ending or another queued event.
    for (const next of pendingEvents) bestEffort(() => emit(next));
    pendingEvents.length = 0;
  }

  function updateStatus() {
    cancelStatusTick?.();
    cancelStatusTick = undefined;
    let text: string | undefined;
    if (stalled.size) {
      let main = false;
      let thinking = false;
      let worker: Extract<StallTarget, { scope: "worker" }> | undefined;
      let workers = 0;
      let oldest = Infinity;
      for (const { event, target } of stalled.values()) {
        if (target.scope === "main") main = true;
        else { workers++; worker = target; }
        thinking ||= event.thinking === true;
        oldest = Math.min(oldest, event.silentSince);
      }
      const { label, nextTickMs } = stallElapsed(oldest);
      const count = `${workers} worker${workers === 1 ? "" : "s"}`;
      const description = worker && stripVTControlCharacters(worker.description).replace(/[\x00-\x1f\x7f-\x9f]/g, " ").replace(/\s+/g, " ").trim();
      const targets = main ? workers ? `main + ${count}` : "main"
        : workers === 1 ? stripVTControlCharacters(truncateToWidth(description || "worker", 12, "…")) : count;
      const hint = main ? workers ? "Esc; /agents, x twice" : "Esc to stop" : "/agents, x twice";
      text = `${targets}: no output ${label} · ${hint}${thinking ? " · may still be thinking" : ""}`;
      cancelStatusTick = scheduleUnref(updateStatus, nextTickMs);
    }
    if (lastStatus !== text) {
      lastStatus = text;
      bestEffort(() => status(text));
    }
  }

  function watch(target: StallTarget, options?: WatchOptions): StallObserver {
    const warningMs = thresholdMs;
    const identity = target.scope === "worker" ? { scope: target.scope, agentId: target.agentId } : { scope: target.scope };
    let call: Call | undefined;
    let episode: ModelStallEvent | undefined;
    let cancelDeadline: (() => void) | undefined;
    let removeAbortListener: (() => void) | undefined;
    let disposed = false;

    function closeEpisode(state: "recovered" | "ended") {
      if (!episode) return;
      const closing = episode;
      episode = undefined;
      stalled.delete(closing.stallId);
      publish({ ...closing, state });
      if (!episode) bestEffort(() => options?.onChange?.(undefined));
      updateStatus();
    }

    function armDeadline() {
      cancelDeadline?.();
      cancelDeadline = undefined;
      if (!call || !warningMs || episode) return;
      const elapsed = Date.now() - call.silentSince;
      if (elapsed < warningMs) {
        cancelDeadline = scheduleUnref(armDeadline, warningMs - elapsed);
        return;
      }
      const event: ModelStallEvent = {
        version: 1, ...identity, state: "stalled", stallId: randomUUID(),
        silentSince: call.silentSince, thresholdMs: warningMs,
        phase: call.firstOutputAt === undefined ? "first_output" : "streaming",
        ...(call.thinking ? { thinking: true } : {}), provider: call.provider, model: call.model,
      };
      call.stalled = true;
      episode = event;
      stalled.set(event.stallId, { event, target });
      publish({ ...event });
      if (episode === event) bestEffort(() => options?.onChange?.({
        silentSince: event.silentSince, phase: event.phase, ...(event.thinking ? { thinking: true } : {}),
      }));
      updateStatus();
    }

    function finish(message?: AssistantMetadata, stopReason = message?.stopReason) {
      const finished = call;
      if (!finished) return;
      const endedAt = Date.now();
      call = undefined;
      removeAbortListener?.();
      removeAbortListener = undefined;
      cancelDeadline?.();
      cancelDeadline = undefined;
      const longestGapMs = Math.max(finished.longestGapMs, endedAt - finished.silentSince);
      if (longestGapMs >= DIAGNOSTIC_GAP_MS) {
        bestEffort(() => log({
          ...identity, startedAt: finished.startedAt, firstOutputAt: finished.firstOutputAt,
          longestGapMs, durationMs: Math.max(0, endedAt - finished.startedAt),
          provider: message?.provider ?? finished.provider, model: message?.model ?? finished.model,
          stopReason, stalled: finished.stalled, responseId: message?.responseId ?? finished.responseId,
        }));
      }
      closeEpisode("ended");
    }

    const observer: StallObserver = {
      observe(event) {
        if (disposed) return;
        switch (event.type) {
          case "context": {
            finish();
            const signal = event.signal;
            if (disposed || signal?.aborted) break;
            const startedAt = Date.now();
            const model = bestEffort(() => options?.model?.());
            call = { startedAt, silentSince: startedAt, longestGapMs: 0, stalled: false, provider: model?.provider, model: model?.id };
            if (signal) {
              const onAbort = () => finish(undefined, "aborted");
              removeAbortListener = () => signal.removeEventListener("abort", onAbort);
              if (signal.aborted) onAbort();
              else signal.addEventListener("abort", onAbort, { once: true });
            }
            armDeadline();
            break;
          }
          case "message_start":
          case "message_update": {
            if (!call) break;
            const message = assistantMetadata(event.message);
            if (!message) break;
            call.provider = message.provider ?? call.provider;
            call.model = message.model ?? call.model;
            // Opening a stream (or synthesizing a terminal message) is not output.
            if (event.type === "message_start") break;
            call.responseId = message.responseId ?? call.responseId;
            const receivedAt = Date.now();
            call.firstOutputAt ??= receivedAt;
            call.longestGapMs = Math.max(call.longestGapMs, receivedAt - call.silentSince);
            call.silentSince = receivedAt;
            call.thinking = event.assistantMessageEvent?.type.startsWith("thinking_") === true;
            closeEpisode("recovered");
            armDeadline();
            break;
          }
          case "message_end": {
            const message = assistantMetadata(event.message);
            if (message) finish(message);
            break;
          }
          case "turn_start":
          case "turn_end":
          case "agent_end":
          case "tool_execution_start":
          case "auto_retry_start":
            finish();
            break;
        }
      },
      dispose() {
        if (disposed) return;
        disposed = true;
        observers.delete(observer);
        finish();
      },
    };
    observers.add(observer);
    return observer;
  }

  return {
    watch,
    configureSession(newSeconds: number) {
      thresholdMs = newSeconds * 1_000;
    },
    reset() {
      for (const observer of observers) observer.dispose();
    },
  };
}

export function registerStallWatch(pi: ExtensionAPI): StallMonitor | undefined {
  if (inChildSessionContext()) return;

  let active: { ctx: ExtensionContext; manager: ExtensionContext["sessionManager"]; id: string; holdEntries: boolean } | undefined;
  let main: StallObserver | undefined;
  let statusUI: ExtensionContext["ui"] | undefined;
  const entries: ModelCallEntry[] = [];

  function isCurrent(ctx: ExtensionContext) {
    // Context accessors throw after runner teardown; identity alone cannot
    // detect a SessionManager whose current session has been replaced in place.
    try {
      return active && ctx.sessionManager === active.manager && active.manager.getSessionId() === active.id;
    } catch {
      return false;
    }
  }

  function flushEntries() {
    const session = active;
    const pending = entries.splice(0);
    if (!session) return;
    for (const entry of pending) {
      if (active !== session || !isCurrent(session.ctx)) return;
      bestEffort(() => pi.appendEntry(MODEL_CALL_ENTRY, entry));
    }
  }

  const monitor = createStallMonitor({
    emit: event => pi.events.emit(MODEL_STALL_EVENT, event),
    status: text => {
      const ctx = active?.ctx;
      const ui = text !== undefined && ctx && isCurrent(ctx) && ctx.hasUI ? ctx.ui : undefined;
      if (statusUI && statusUI !== ui) {
        try { statusUI.setStatus(MODEL_STALL_EVENT, undefined); } catch { /* Old UI may be torn down. */ }
      }
      statusUI = ui;
      ui?.setStatus(MODEL_STALL_EVENT, text);
    },
    log: entry => {
      if (!active) return;
      entries.push(entry);
      if (!active.holdEntries) flushEntries();
    },
  });

  function resetSession() {
    monitor.reset();
    flushEntries(); // Save pending diagnostics before Pi replaces the parent context.
    main = undefined;
    active = undefined;
  }

  pi.on("session_start", (_event, ctx) => {
    resetSession();
    const manager = ctx.sessionManager;
    active = { ctx, manager, id: manager.getSessionId(), holdEntries: false };
    monitor.configureSession(loadSettings(ctx.cwd).stallWarningSeconds ?? DEFAULT_STALL_WARNING_SECONDS);
    main = monitor.watch({ scope: "main" }, { model: () => ctx.model });
  });
  pi.on("session_shutdown", resetSession);

  function observe(event: StallSourceEvent, ctx: ExtensionContext) {
    if (isCurrent(ctx)) main?.observe(event);
  }

  // Hold even worker entries while the parent could be awaiting an extension
  // in message_end. Pi persists the message only after that dispatch completes.
  function start(event: StallSourceEvent, ctx: ExtensionContext) {
    if (!active || !isCurrent(ctx)) return;
    active.holdEntries = true;
    main?.observe(event);
  }
  function settle(event: StallSourceEvent, ctx: ExtensionContext) {
    const session = active;
    if (!session || !isCurrent(ctx)) return;
    main?.observe(event);
    if (active !== session) return;
    session.holdEntries = false;
    flushEntries();
  }
  pi.on("agent_start", start);
  pi.on("turn_start", start);
  pi.on("context", (event, ctx) => observe({ type: event.type, signal: ctx.signal }, ctx));
  pi.on("message_start", observe);
  pi.on("message_update", observe);
  pi.on("message_end", observe);
  pi.on("turn_end", settle);
  pi.on("agent_end", settle);
  pi.on("tool_execution_start", observe);
  return monitor;
}
