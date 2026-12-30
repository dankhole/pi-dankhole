import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { OpenAICodexWebSocketDebugStats } from "@earendil-works/pi-ai";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { registerProviderTrace } from "../../src/session/provider-trace.js";
import * as socket from "../../src/session/provider-websocket.js";
import { ctx, hermeticDir, makePi } from "../workers/helpers/boot-extension.js";

const api = "openai-codex-responses";
const session = "PRIVATE_SESSION";
const payload = Object.freeze({ stream: true, store: false, input: Object.freeze([]), prompt_cache_key: session });
const notification = Object.freeze({ role: "custom", customType: "subagent-notification", content: "PRIVATE_RESULT",
  details: { id: "PRIVATE_WORKER", others: [{ id: "PRIVATE_OTHER" }] } });
const user = { role: "user", content: "<task-notification>PRIVATE_PROMPT</task-notification>" };
const unknown = { connection: "unknown", context: "unknown" };
const initial: OpenAICodexWebSocketDebugStats = {
  requests: 4, connectionsCreated: 1, connectionsReused: 3, fullContextRequests: 2, deltaRequests: 2,
  websocketFailures: 0, sseFallbacks: 0, cachedContextRequests: 4, storeTrueRequests: 0, lastInputItems: 10,
  lastPreviousResponseId: "resp_PRIVATE_PREVIOUS", lastWebSocketError: "PRIVATE_TRANSPORT_ERROR",
};

afterEach(() => vi.restoreAllMocks());

type ReadStats = NonNullable<ReturnType<typeof socket.loadWebSocketStats>>;

async function trace(read?: ReadStats) {
  onTestFinished(hermeticDir().restore);
  const { pi, commands, lifecycle } = makePi();
  const context = ctx({ sessionManager: { getSessionId: () => session } });
  const load = vi.spyOn(socket, "loadWebSocketStats").mockReturnValue(read);
  registerProviderTrace(pi);
  expect(load).not.toHaveBeenCalled();
  expect(lifecycle.has("context")).toBe(false);
  await commands.get("provider-trace").handler("on", context);
  const send = (type: string, fields: object = {}) => {
    expect(lifecycle.get(type)({ type, ...fields }, context)).toBeUndefined();
  };
  const stream = (type: string, response: object = {}) => send("provider_stream_event", { api, data: { type, response } });
  const request = (messages?: unknown[], body: object = payload) => {
    if (messages) send("context", { messages: Object.freeze(messages) });
    send("before_provider_request", { payload: body });
  };
  const end = (errorMessage?: string) => {
    send("message_end", { message: { role: "assistant", api, provider: "openai-codex", model: "gpt-test",
      stopReason: errorMessage ? "error" : "stop", errorMessage, usage: {} } });
    const log = readFileSync(join(process.env.PI_CODING_AGENT_DIR!, "diagnostics", "codex-provider.jsonl"), "utf8");
    expect(log).not.toContain("PRIVATE_");
    return JSON.parse(log.trim().split("\n").at(-1)!);
  };
  return { send, stream, request, end };
}

it("separates run starts from the last input, including steers, reminders, tool continuations and retries", async () => {
  const { send, request, end } = await trace();
  const reminder = { role: "custom", customType: "compact-tools:question-reminder", content: "PRIVATE_REMINDER" };
  const launches = { role: "assistant", content: [
    { type: "toolCall", name: "Agent", arguments: { prompt: "PRIVATE_LAUNCH" } },
    { type: "toolCall", name: "Agent", arguments: { resume: "PRIVATE_RESUME" } },
    { type: "toolCall", name: "get_subagent_result" }, { type: "text", text: "Agent PRIVATE_TEXT" },
  ] };
  const tool = { role: "toolResult", toolName: "Agent", content: "PRIVATE_OUTPUT" };
  send("before_agent_start", { messageType: "custom", message: notification });
  send("message_end", { message: notification });
  request([user, launches, tool, notification, reminder]);
  expect(end().worker).toEqual({ trigger: "notification", notifications: 1, launches: 2, startedByNotification: true });
  request([user, launches, tool, notification, reminder]);
  expect(end().worker).toEqual({ trigger: "notification", notifications: 1, launches: 2 });
  request([notification, launches, tool]);
  expect(end().worker).toEqual({ trigger: "tool", notifications: 1, launches: 2 });
  send("before_agent_start", { messageType: "user", prompt: "PRIVATE_START" });
  request([notification, user, reminder]);
  expect(end().worker).toEqual({ trigger: "user", notifications: 1, launches: 0, startedByNotification: false });
  request([notification, user, launches, tool, notification]);
  expect(end().worker).toEqual({ trigger: "notification", notifications: 2, launches: 2 });
  request([user, { role: "custom", customType: "PRIVATE_OTHER_TYPE" }]);
  expect(end().worker).toEqual({ trigger: "other", notifications: 0, launches: 0 });
});

it("recounts only visible structured context and never reuses a previous request's counts or origin", async () => {
  const { send, request, end } = await trace();
  const summary = { role: "compactionSummary", summary: "Agent subagent-notification PRIVATE_SUMMARY" };
  send("before_agent_start", { messageType: "custom", message: notification });
  send("context", { messages: [notification] });
  send("agent_end");
  request([summary, user]);
  expect(end().worker).toEqual({ trigger: "user", notifications: 0, launches: 0 });
  request([summary]);
  expect(end().worker).toEqual({ trigger: "unknown", notifications: 0, launches: 0 });
  request();
  expect(end().worker).toEqual({ trigger: "unknown" });
  send("context", { messages: null });
  expect(end().worker).toEqual({ trigger: "unknown" });
});

it("distinguishes a final block from an earlier failed attempt followed by a different error", async () => {
  const { request, send, end } = await trace();
  request([user]);
  send("provider_stream_event", { api, data: { type: "error", message: "Request blocked." } });
  expect(end("WebSocket error")).toMatchObject({ blocked: true, finalBlocked: false });
  request([user]);
  expect(end("Codex error: Request blocked.")).toMatchObject({ blocked: true, finalBlocked: true });
});

it("uses only paired session counters and never logs the stats, previous ID, or context", async () => {
  const stats = { ...initial };
  const read = vi.fn(() => stats);
  const { request, stream, end } = await trace(read);
  request([user]);
  stats.requests++; stats.connectionsCreated++; stats.fullContextRequests++;
  stream("response.created", { previous_response_id: null });
  stream("response.completed");
  expect(end().websocket).toEqual({ connection: "new", context: "full", previousResponseIdPresent: false });
  request([notification]);
  stats.requests++; stats.connectionsReused++; stats.deltaRequests++;
  stream("response.created", { previous_response_id: "resp_PRIVATE_CONTEXT" });
  stream("response.failed");
  expect(end().websocket).toEqual({ connection: "reused", context: "delta", previousResponseIdPresent: true });
  request([user]);
  stats.requests++; stats.connectionsReused++; stats.fullContextRequests++;
  stream("response.completed");
  expect(end().websocket).toEqual({ connection: "reused", context: "full" });
  expect(read.mock.calls).toEqual(Array(6).fill([session]));
});

it.each([
  { source: "missing", read: undefined },
  { source: "isolated", read: () => undefined },
  { source: "stale", read: () => initial },
  { source: "missing baseline", read: vi.fn<ReadStats>(() => initial).mockReturnValueOnce(undefined) },
  { source: "missing final sample", read: vi.fn<ReadStats>(() => undefined).mockReturnValueOnce(initial) },
  { source: "throwing", read: () => { throw Error("PRIVATE_GETTER"); } },
])("does not infer WebSocket state from a stream or previous ID with $source stats", async ({ read }) => {
  const { request, stream, end } = await trace(read);
  request([notification]);
  stream("response.created", { previous_response_id: "resp_PRIVATE_CONTEXT" });
  expect(end().websocket).toEqual({ ...unknown, previousResponseIdPresent: true });
});

it("rejects resets, inconsistent counters, fallback, HTTP, ambiguous retries, and other sessions", async () => {
  const stats = { ...initial };
  const { request, stream, end, send } = await trace(() => stats);
  const next = { requests: 5, connectionsReused: 4, deltaRequests: 3 };
  for (const changes of [{ requests: 0 }, { ...next, connectionsReused: 3 }, { ...next, fullContextRequests: 3 },
    { ...next, deltaRequests: NaN }, { ...next, websocketFailures: 1 }, { ...next, sseFallbacks: 1 },
    { ...next, websocketFallbackActive: true }, { requests: 6, connectionsReused: 5, deltaRequests: 4 }]) {
    Object.assign(stats, initial, { websocketFallbackActive: false });
    request([user]);
    Object.assign(stats, changes);
    stream("response.completed");
    expect(end().websocket).toEqual(unknown);
  }
  for (const kind of ["http", "retry", "duplicate", "other", "no-stream", "multiple-created"]) {
    Object.assign(stats, initial);
    request([user], kind === "other" ? { ...payload, prompt_cache_key: "PRIVATE_OTHER" } : payload);
    Object.assign(stats, next);
    if (kind === "http") send("after_provider_response", { status: 200, headers: {} });
    if (kind === "retry") stream("error");
    if (kind === "duplicate") request();
    if (kind === "multiple-created") {
      stream("response.created", { previous_response_id: "resp_PRIVATE_A" });
      stream("response.created", { previous_response_id: null });
    }
    if (kind !== "no-stream") stream("response.completed");
    expect(end().websocket).toEqual(unknown);
  }
});
