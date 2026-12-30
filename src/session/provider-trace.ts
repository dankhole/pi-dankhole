import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { type ContextEvent, type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { isCodexRequestBlock } from "./codex-request-block.js";
import { loadWebSocketStats, snapshot, unknownWebSocket, webSocketDelta } from "./provider-websocket.js";

const NOTIFICATION = "subagent-notification";

const CODEX_API = "openai-codex-responses";
const MAX_LOG_BYTES = 512 * 1024;
const TERMINAL_EVENTS = ["error", "response.failed", "response.completed", "response.done", "response.incomplete"] as const;
type TerminalEvent = (typeof TERMINAL_EVENTS)[number];

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

// Only use these on structured code/type fields, never on a message or parameter name.
function code(value: unknown): string | undefined {
  return typeof value === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(value) ? value : undefined;
}

function responseId(value: unknown): string | undefined {
  return typeof value === "string" && /^resp_[A-Za-z0-9_-]{1,120}$/.test(value) ? value : undefined;
}

function isBlocked(value: unknown): boolean {
  return typeof value === "string" && /\brequest blocked\b/i.test(value);
}

function summarize(payload: Record<string, unknown>, input: unknown[]) {
  const roles = { developer: 0, system: 0, user: 0, assistant: 0, other: 0 };
  let imageCount = 0;
  let toolCalls = 0;
  let toolResults = 0;
  let reasoningItems = 0;
  for (const value of input) {
    const item = object(value);
    switch (item?.role) {
      case "developer": case "system": case "user": case "assistant": roles[item.role]++; break;
      default: roles.other++;
    }
    if (item?.type === "reasoning") reasoningItems++;
    if (item?.type === "function_call" || item?.type === "custom_tool_call" || item?.type === "tool_search_call") toolCalls++;
    if (item?.type === "function_call_output" || item?.type === "custom_tool_call_output" || item?.type === "tool_search_output") toolResults++;
    if (Array.isArray(item?.content)) {
      for (const part of item.content) if (object(part)?.type === "input_image") imageCount++;
    }
  }
  const effort = object(payload.reasoning)?.effort;
  return {
    // This is a hook-time snapshot, not the bytes actually sent over the wire.
    jsonBytes: Buffer.byteLength(JSON.stringify(payload)),
    inputItems: input.length, roles, reasoningItems, imageCount, toolCalls, toolResults,
    toolDefinitions: Array.isArray(payload.tools) ? payload.tools.length : 0,
    reasoningEffort: typeof effort === "string" && /^(none|minimal|low|medium|high|xhigh|max)$/.test(effort) ? effort : undefined,
  };
}

// Pi converts extension messages to user messages after this hook. Count the
// visible custom messages (a coalesced batch is one), not workers or receipts.
function summarizeWorker(messages: ContextEvent["messages"], startedByNotification?: boolean) {
  let trigger: "notification" | "user" | "tool" | "other" | "unknown" = "unknown";
  let notifications = 0;
  let launches = 0;
  for (const message of messages) {
    switch (message.role) {
      case "system": break;
      case "assistant":
        trigger = "unknown";
        for (const part of message.content) if (part.type === "toolCall" && part.name === "Agent") launches++;
        break;
      case "custom":
        // This package appends question reminders *after* the starting input.
        if (message.customType === "compact-tools:question-reminder") break;
        if (message.customType === NOTIFICATION) {
          trigger = "notification";
          notifications++;
        } else trigger = "other";
        break;
      case "user": trigger = "user"; break;
      case "toolResult": trigger = "tool"; break;
      case "bashExecution": if (!message.excludeFromContext) trigger = "other"; break;
      // A summary is not evidence of the messages it replaced.
      default: trigger = "unknown";
    }
  }
  return { trigger, notifications, launches, startedByNotification };
}

interface Attempt {
  started: number;
  baseline?: ReturnType<typeof snapshot>;
  created?: boolean;
  ambiguous: boolean;
  previousResponseIdPresent?: boolean;
  request: ReturnType<typeof summarize>;
  httpCount: number;
  firstHttpStatus?: number;
  lastHttpStatus?: number;
  httpRequestId?: string;
  streamSeen: boolean;
  firstStreamMs?: number;
  responseId?: string;
  terminal?: TerminalEvent;
  streamError?: { code?: string; type?: string };
  incompleteReason?: string;
  blocked: boolean;
}

function append(path: string, row: object): void {
  const line = JSON.stringify(row) + "\n";
  if ((statSync(path, { throwIfNoEntry: false })?.size ?? 0) + Buffer.byteLength(line) > MAX_LOG_BYTES) {
    try {
      renameSync(path, `${path}.previous`);
    } catch (error) {
      // Another enabled Pi can have rotated the shared file since our stat.
      if (object(error)?.code !== "ENOENT") throw error;
    }
  }
  appendFileSync(path, line, { encoding: "utf8", mode: 0o600 });
}

export function registerProviderTrace(pi: ExtensionAPI): void {
  let capture: { id: string; session: string; path: string; sequence: number; readStats: ReturnType<typeof loadWebSocketStats> } | undefined;
  let pending: Attempt | undefined;
  let worker: ReturnType<typeof summarizeWorker> | undefined;
  let startedByNotification: boolean | undefined;
  let unsubscribe: (() => void)[] = [];

  const clearRequest = () => {
    pending = worker = startedByNotification = undefined;
  };
  const stop = () => {
    capture = undefined;
    clearRequest();
    for (const off of unsubscribe) off();
    unsubscribe = [];
  };
  const active = (ctx: { sessionManager: { getSessionId(): string } }) => capture?.session === ctx.sessionManager.getSessionId();

  pi.registerCommand("provider-trace", {
    description: "Toggle local Codex diagnostics for this session (off by default)",
    handler: async (args, ctx) => {
      const action = args.trim().toLowerCase() || (capture ? "off" : "on");
      if (action === "off") {
        stop();
        ctx.ui.notify("Provider trace is off. Existing logs are kept.", "info");
        return;
      }
      if (action !== "on" && action !== "status") {
        ctx.ui.notify("Usage: /provider-trace [on|off|status]", "warning");
        return;
      }
      const path = join(getAgentDir(), "diagnostics", "codex-provider.jsonl");
      if (action === "on" && !capture) {
        try {
          mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        } catch {
          ctx.ui.notify("Provider trace could not create the local log directory.", "warning");
          return;
        }
        capture = { id: randomUUID(), session: ctx.sessionManager.getSessionId(), path, sequence: 0, readStats: loadWebSocketStats() };
        unsubscribe = [
          pi.on("before_agent_start", (event, startCtx) => {
            if (!active(startCtx)) return;
            clearRequest();
            if (event.messageType === "user") startedByNotification = false;
            if (event.messageType === "custom" && typeof event.message?.customType === "string") {
              startedByNotification = event.message.customType === NOTIFICATION;
            }
          }),
          pi.on("context", (event, contextCtx) => {
            if (!active(contextCtx)) return;
            const start = startedByNotification;
            clearRequest(); // Only the first request can be tied to before_agent_start.
            try {
              worker = summarizeWorker(event.messages, start);
            } catch {
              // Do not report zero counts for an unreadable context.
            }
          }),
          pi.on("agent_end", (_event, endCtx) => { if (active(endCtx)) clearRequest(); }),
          pi.on("before_provider_request", (event, requestCtx) => {
            if (!capture || !active(requestCtx)) return;
            const ambiguous = !!pending;
            if (ambiguous) worker = undefined;
            pending = undefined;
            const body = object(event.payload);
            if (!body || !Array.isArray(body.input) || body.stream !== true || body.store !== false) return;
            const started = performance.now();
            try {
              const baseline = worker && body.prompt_cache_key === capture.session ? snapshot(capture.readStats, capture.session) : undefined;
              pending = { started, request: summarize(body, body.input), baseline, ambiguous, httpCount: 0, streamSeen: false, blocked: false };
            } catch {
              // Diagnostics must not throw into the request pipeline.
            }
          }),
          pi.on("after_provider_response", (event, responseCtx) => {
            if (!pending || !active(responseCtx)) return;
            pending.httpCount++;
            pending.firstHttpStatus ??= event.status;
            pending.lastHttpStatus = event.status;
            const id = event.headers["x-request-id"];
            pending.httpRequestId = typeof id === "string" && /^req_[A-Za-z0-9_-]{1,120}$/.test(id) ? id : undefined;
          }),
          pi.on("provider_stream_event", (event, streamCtx) => {
            if (!pending || event.api !== CODEX_API || !active(streamCtx)) return;
            if (!pending.streamSeen) {
              pending.streamSeen = true;
              pending.firstStreamMs = Math.round(performance.now() - pending.started);
            }
            const data = object(event.data);
            if (pending.terminal) pending.ambiguous = true;
            if (data?.type === "response.created") {
              if (pending.created) pending.ambiguous = true;
              pending.created = true;
              const response = object(data.response);
              pending.responseId = responseId(response?.id);
              const previous = response?.previous_response_id;
              if (previous === null) pending.previousResponseIdPresent = false;
              else if (typeof previous === "string" && previous.length > 0) pending.previousResponseIdPresent = true;
              return;
            }
            const terminal = TERMINAL_EVENTS.find(type => type === data?.type);
            if (!terminal) return;
            const response = object(data?.response);
            pending.responseId = responseId(response?.id) ?? pending.responseId;
            pending.terminal = terminal;
            pending.incompleteReason = code(object(response?.incomplete_details)?.reason);
            if (terminal === "error" || terminal === "response.failed") {
              const error = object(terminal === "error" ? data?.error : response?.error);
              // Keep the last structured error even if an internal retry later succeeds.
              pending.streamError = {
                code: code(terminal === "error" ? data?.code : undefined) ?? code(error?.code),
                type: code(error?.type),
              };
              pending.blocked ||= isBlocked(data?.message) || isBlocked(error?.message);
            }
          }),
          pi.on("message_end", (event, messageCtx) => {
            if (!capture || !active(messageCtx) || event.message.role !== "assistant") return;
            const attempt = pending;
            const context = worker;
            clearRequest();
            const message = event.message;
            if (message.api !== CODEX_API) return;
            const websocket = attempt?.streamSeen && !attempt.httpCount && !attempt.ambiguous ? {
              ...webSocketDelta(attempt.baseline, attempt.baseline && snapshot(capture.readStats, capture.session)),
              previousResponseIdPresent: attempt.previousResponseIdPresent,
            } : unknownWebSocket;
            try {
              append(capture.path, {
                schema: 1, capture: capture.id, sequence: ++capture.sequence, at: new Date().toISOString(),
                worker: context ?? { trigger: "unknown" }, websocket,
                model: /^[a-zA-Z0-9._:-]{1,100}$/.test(message.model) ? message.model : undefined,
                thinkingLevel: message.thinkingLevel,
                result: message.stopReason, finalBlocked: isCodexRequestBlock(message),
                blocked: !!attempt?.blocked || isBlocked(message.errorMessage),
                responseId: responseId(message.responseId) ?? attempt?.responseId,
                elapsedMs: attempt ? Math.round(performance.now() - attempt.started) : message.durationMs,
                firstStreamMs: attempt?.firstStreamMs,
                transport: attempt?.httpCount ? "http" : attempt?.streamSeen ? "likely-websocket" : "unknown",
                httpCount: attempt?.httpCount, firstHttpStatus: attempt?.firstHttpStatus,
                lastHttpStatus: attempt?.lastHttpStatus, httpRequestId: attempt?.httpRequestId,
                streamTerminal: attempt?.terminal, streamError: attempt?.streamError,
                incompleteReason: attempt?.incompleteReason, request: attempt?.request,
                inputTokens: message.usage.input, outputTokens: message.usage.output,
                cacheReadTokens: message.usage.cacheRead, cacheWriteTokens: message.usage.cacheWrite,
              });
            } catch {
              stop();
              messageCtx.ui.notify("Provider trace stopped: could not write the local log.", "warning");
            }
          }),
        ];
      }
      ctx.ui.notify(capture ? `Provider trace is on for this session: ${capture.path}` : "Provider trace is off.", "info");
    },
  });
  pi.on("session_start", stop);
  pi.on("session_shutdown", stop);
}
