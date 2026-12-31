import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createAssistantMessageEventStream, fauxAssistantMessage, type Model, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import { getAgentDir, type SessionBeforeCompactEvent } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerCompactionRecovery } from "../../src/session/compaction-recovery.js";
import { runInChildSessionContext } from "../../src/workers/child-context.js";
import { ctx, type Hermetic, hermeticDir, makePi } from "../workers/helpers/boot-extension.js";

const IDLE = "WebSocket idle timeout after 300000ms";
const SUMMARY = "PRIVATE_summary";
const success = () => fauxAssistantMessage(SUMMARY);
const fail = (errorMessage = IDLE) => fauxAssistantMessage([], { stopReason: "error", errorMessage });
let scratch: Hermetic;
let log: string;
let settings: string;

function save(values: Record<string, unknown>) {
  writeFileSync(settings, JSON.stringify(values));
}

beforeEach(() => {
  scratch = hermeticDir();
  log = join(getAgentDir(), "diagnostics", "codex-compaction.jsonl");
  settings = join(getAgentDir(), "compact-tools.json");
});
afterEach(() => { vi.useRealTimers(); scratch.restore(); });

function fixture(...answers: ReturnType<typeof success>[]) {
  const { pi, commands, lifecycle } = makePi();
  pi.getThinkingLevel = () => "medium";
  pi.getSettings.mockReturnValue({ retry: { baseDelayMs: 1 } });
  const streamSimple = vi.fn((model: Model, _context: unknown, options: SimpleStreamOptions) => {
    const stream = createAssistantMessageEventStream();
    if (options.transport === "sse") options.onResponse?.({ status: 200, headers: { authorization: "PRIVATE_header" } }, model);
    options.onProviderStreamEvent?.({ type: "response.created", response: { id: "PRIVATE_id" } }, model);
    const response = answers.shift();
    if (!response) throw new Error("Unexpected model call");
    if (response.stopReason === "stop") options.onProviderStreamEvent?.({ type: "response.output_text.delta", delta: SUMMARY }, model);
    stream.end(response);
    return stream;
  });
  const context = ctx({
    model: { id: "PRIVATE_model", provider: "openai-codex", api: "openai-codex-responses", reasoning: true },
    modelRegistry: { streamSimple },
  });
  const abort = new AbortController();
  const event: SessionBeforeCompactEvent = {
    type: "session_before_compact", reason: "threshold", willRetry: false, signal: abort.signal, branchEntries: [],
    customInstructions: "PRIVATE_instructions",
    preparation: {
      firstKeptEntryId: "PRIVATE_leaf", tokensBefore: 201_000,
      previousSummary: "PRIVATE_previous", isSplitTurn: false,
      messagesToSummarize: [{ role: "user", content: "PRIVATE_user", timestamp: 123 }], turnPrefixMessages: [],
      settings: { enabled: true, reserveTokens: 72_000, keepRecentTokens: 20_000 },
      fileOps: { read: new Set(["PRIVATE_file"]), written: new Set(), edited: new Set() },
    },
  };
  registerCompactionRecovery(pi);
  lifecycle.get("session_start")({ reason: "startup" }, context);
  const command = (arg: string) => commands.get("compaction-recovery").handler(arg, context);
  const run = () => lifecycle.get("session_before_compact")(event, context);
  const transports = () => streamSimple.mock.calls.map(([, , options]) => options.transport);
  return { pi, event, context, streamSimple, command, run, transports, abort, lifecycle };
}

function rows() {
  const text = readFileSync(log, "utf8");
  expect(text).not.toContain("PRIVATE_");
  return text.trim().split("\n").map(line => JSON.parse(line));
}

describe("opt-in Codex compaction recovery", () => {
  it("is off by default, restricts activation to physical Codex in one session, and never sends a prompt", async () => {
    const h = fixture();
    await h.command("");
    await h.command("invalid");
    expect(await h.run()).toBeUndefined();
    await h.command("on");
    h.context.model.api = "pi-virtual";
    expect(await h.run()).toBeUndefined();
    h.context.model.api = "openai-codex-responses";
    h.context.model.provider = "custom";
    expect(await h.run()).toBeUndefined();
    h.context.model.provider = "openai-codex";
    h.context.sessionManager.getSessionId.mockReturnValue("replacement");
    expect(await h.run()).toBeUndefined();
    h.context.sessionManager.getSessionId.mockReturnValue("s1");
    for (const boundary of ["session_start", "session_shutdown"]) {
      await h.command("on");
      h.lifecycle.get(boundary)({}, h.context);
      expect(await h.run()).toBeUndefined();
    }
    expect(h.streamSimple).not.toHaveBeenCalled();
    expect(h.pi.sendMessage).not.toHaveBeenCalled();
    expect(h.pi.appendEntry).not.toHaveBeenCalled();
    expect(existsSync(dirname(log))).toBe(false);
    expect(existsSync(settings)).toBe(false);
  });

  it("never installs the command or custom compactor in child sessions", async () => {
    save({ recoverCompactions: true, recoveryDiagnostics: true });
    const { pi, commands, lifecycle } = makePi();
    await runInChildSessionContext(async () => registerCompactionRecovery(pi));
    expect(commands.size).toBe(0);
    expect(lifecycle.size).toBe(0);
    expect(existsSync(dirname(log))).toBe(false);
  });

  it("uses the session-start snapshot; override and reset never write settings or implicitly enable logging", async () => {
    const saved = { recoverCompactions: true, recoveryDiagnostics: false };
    save(saved);
    const h = fixture(success(), fail(), success(), success());
    await h.command("status");
    expect(h.context.ui.notify).toHaveBeenLastCalledWith(expect.stringContaining("saved default: on; session override: none"), "info");
    await h.command("off");
    expect(h.context.ui.notify).toHaveBeenLastCalledWith(expect.stringContaining("saved default: on; session override: off"), "info");
    expect(await h.run()).toBeUndefined();
    await h.command("reset");
    expect((await h.run()).compaction).toBeDefined();
    expect(JSON.parse(readFileSync(settings, "utf8"))).toEqual(saved);
    save({ recoverModelRequests: true, recoveryDiagnostics: true });
    await h.command("on");
    expect(h.context.ui.notify).toHaveBeenLastCalledWith(expect.stringContaining("Diagnostics: off"), "info");
    expect((await h.run()).compaction).toBeDefined();
    expect(h.transports()).toEqual(["auto", "auto", "sse"]);
    expect(h.streamSimple.mock.calls[1][2].onProviderStreamEvent).toBeUndefined();
    h.lifecycle.get("session_start")({ reason: "reload" }, h.context);
    expect(await h.run()).toBeUndefined();
    await h.command("on");
    expect(h.context.ui.notify).toHaveBeenLastCalledWith(expect.stringContaining(log), "info");
    expect(existsSync(dirname(log))).toBe(false);
    expect((await h.run()).compaction).toBeDefined();
    expect(rows().map(row => row.event)).toEqual(["start", "attempt", "end"]);
    await h.command("reset");
    expect(await h.run()).toBeUndefined();
  });

  it("leaves no settings or diagnostics behind when only the session shortcut is used", async () => {
    const h = fixture(fail(), success());
    await h.command("on");
    expect((await h.run()).compaction).toBeDefined();
    expect(h.transports()).toEqual(["auto", "sse"]);
    expect(existsSync(settings)).toBe(false);
    expect(existsSync(dirname(log))).toBe(false);
  });

  it("keeps unvalidated Pi settings and event fields out of diagnostics and retry UI", async () => {
    save({ recoverCompactions: true, recoveryDiagnostics: true });
    const h = fixture(fail(), success());
    Object.assign(h.context, { mode: "tui", hasUI: true });
    for (const malformed of [
      { transport: "PRIVATE_transport" }, { transport: ["sse"] },
      { retry: { enabled: "PRIVATE_enabled" } }, { retry: { maxRetries: "PRIVATE_budget" } },
      { retry: { maxRetries: { text: "PRIVATE_object" } } }, { retry: { maxRetries: 2 ** 40 } },
      { retry: { baseDelayMs: "PRIVATE_delay" } }, { retry: { maxAgentDelayMs: -1 } },
    ]) {
      h.pi.getSettings.mockReturnValue(malformed);
      expect(await h.run()).toBeUndefined();
    }
    expect(h.streamSimple).not.toHaveBeenCalled();
    expect(existsSync(dirname(log))).toBe(false);
    h.pi.getSettings.mockReturnValue({ transport: "websocket-cached", retry: { maxRetries: 1, baseDelayMs: 1 } });
    Object.assign(h.event, { reason: "PRIVATE_reason" });
    Object.assign(h.event.preparation, { tokensBefore: "PRIVATE_count" });
    expect((await h.run()).compaction).toBeDefined();
    expect(h.transports()).toEqual(["websocket-cached", "sse"]);
    const data = rows();
    expect(data[0]).not.toHaveProperty("tokensBefore");
    expect(data[0]).not.toHaveProperty("reason");
    expect(data[1].transport).toBe("websocket-cached");
    expect(JSON.stringify([h.context.ui.notify.mock.calls, h.context.ui.setWidget.mock.calls])).not.toContain("PRIVATE_");
  });

  it("switches on a scheduled idle retry only, reuses Pi budgets and resets for the split-turn prefix", async () => {
    save({ recoveryDiagnostics: true });
    const h = fixture(fail("WebSocket closed 1012"), fail(), success(), success());
    h.pi.getSettings.mockReturnValue({
      httpIdleTimeoutMs: 777, websocketConnectTimeoutMs: 888,
      retry: { maxRetries: 2, baseDelayMs: 1, provider: { maxRetries: 0, maxRetryDelayMs: 333 } },
    });
    h.event.preparation.isSplitTurn = true;
    h.event.preparation.turnPrefixMessages = [...h.event.preparation.messagesToSummarize];
    await h.command("on");
    await h.command("on");
    const result = await h.run();
    expect(result.compaction.summary).toContain("Turn Context");
    expect(h.transports()).toEqual(["auto", "auto", "sse", "auto"]);
    for (const [, , options] of h.streamSimple.mock.calls) {
      expect(options).toMatchObject({ timeoutMs: 777, websocketConnectTimeoutMs: 888, maxRetries: 0,
        maxRetryDelayMs: 333, reasoning: "medium", cacheRetention: "none", identity: { client: "pi-coding-agent" } });
    }
    const data = rows();
    expect(new Set(data.map(row => row.operation)).size).toBe(1);
    expect(data[2].inputChars).toBeGreaterThan(0);
    expect(data[2].inputChars).toBe(data[3].inputChars);
    expect(data[2]).not.toHaveProperty("firstTextMs");
    expect(data[5].summaryChars).toBe(result.compaction.summary.length);
    expect(data).toMatchObject([
      { event: "start", tokensBefore: 201000, prefixMessages: 1, maxRetries: 2 },
      { event: "attempt", attempt: 1, outcome: "provider_error" },
      { event: "attempt", attempt: 2, outcome: "websocket_idle", firstEventMs: expect.any(Number) },
      { event: "attempt", attempt: 3, stage: "history", transport: "sse", fallback: true, httpStatus: 200, firstTextMs: expect.any(Number) },
      { event: "attempt", attempt: 1, stage: "turn_prefix", fallback: false },
      { event: "end", outcome: "generated", elapsedMs: expect.any(Number) },
    ]);
    expect(h.pi.sendMessage).not.toHaveBeenCalled();
  });

  it.each([
    ["blocked", "Codex error: Request blocked. PRIVATE_error; fetch failed"],
    ["auth", "Your authentication token has expired. PRIVATE_error"],
    ["quota", "The usage limit has been reached PRIVATE_error"],
    ["quota", "usage_limit_reached PRIVATE_error; fetch failed"],
    ["auth", "403 Forbidden PRIVATE_error; WebSocket error"],
    ["invalid_request", "invalid_request_error PRIVATE_error; network error"],
    ["cancelled", "Request aborted: PRIVATE_error; fetch failed"],
  ])("does not retry %s or leak the error", async (outcome, text) => {
    save({ recoveryDiagnostics: true });
    const h = fixture(fail(text));
    await h.command("on");
    expect(await h.run()).toEqual({ cancel: true });
    expect(h.transports()).toEqual(["auto"]);
    expect(rows().at(-1)).toMatchObject({ outcome });
    expect(JSON.stringify(h.context.ui.notify.mock.calls)).not.toContain("PRIVATE_error");
  });

  it("respects terminal HTTP status even when the error text is an exact timeout and diagnostics are off", async () => {
    const h = fixture();
    h.streamSimple.mockImplementationOnce((model, _context, options) => {
      options.onResponse?.({ status: 401, headers: {} }, model);
      const stream = createAssistantMessageEventStream();
      stream.end(fail());
      return stream;
    });
    await h.command("on");
    expect(await h.run()).toEqual({ cancel: true });
    expect(h.transports()).toEqual(["auto"]);
    expect(h.context.ui.notify).toHaveBeenCalledWith(expect.stringContaining("failed (auth)"), "error");
    expect(existsSync(dirname(log))).toBe(false);
  });

  it("does not promote other timeouts or a provider quoting the idle message to SSE", async () => {
    const h = fixture(fail("WebSocket connect timeout after 20000ms"), fail(`Gateway timeout: ${IDLE}`), success());
    await h.command("on");
    expect((await h.run()).compaction).toBeDefined();
    expect(h.transports()).toEqual(["auto", "auto", "auto"]);
  });

  it("ignores unrelated extension checkpoint details even when the previous summary matches", async () => {
    const h = fixture(success());
    h.event.branchEntries.push({
      type: "compaction", id: "test", parentId: null, timestamp: new Date().toISOString(), fromHook: true,
      summary: "PRIVATE_previous", tokensBefore: 12, firstKeptEntryId: "first", details: { readFiles: ["unrelated"] },
    });
    await h.command("on");
    expect((await h.run()).compaction.details.readFiles).toEqual(["PRIVATE_file"]);
  });

  it("honors disabled retries, explicit provider timeout and SSE preference", async () => {
    save({ recoveryDiagnostics: true });
    const h = fixture(fail());
    h.pi.getSettings.mockReturnValue({ transport: "sse", retry: { enabled: false, provider: { timeoutMs: 555 } } });
    await h.command("on");
    expect(await h.run()).toEqual({ cancel: true });
    expect(h.transports()).toEqual(["sse"]);
    expect(h.streamSimple.mock.calls[0][2].timeoutMs).toBe(555);
    expect(rows()[0].maxRetries).toBe(0);
  });

  it("uses at most the original retry budget and never falls through to native compaction on failure", async () => {
    save({ recoveryDiagnostics: true });
    const h = fixture(fail(), fail("fetch failed"), fail("fetch failed"), fail("fetch failed"));
    await h.command("on");
    expect(await h.run()).toEqual({ cancel: true });
    expect(h.transports()).toEqual(["auto", "sse", "sse", "sse"]);
    expect(rows().at(-1).outcome).toBe("provider_error");
    expect(h.pi.sendMessage).not.toHaveBeenCalled();
  });

  it("counts down Pi's backoff, then clears only its own widget on completion", async () => {
    vi.useFakeTimers();
    const h = fixture(fail(), success());
    h.pi.getSettings.mockReturnValue({ retry: { maxRetries: 1, baseDelayMs: 3_000 } });
    Object.assign(h.context, { mode: "tui", hasUI: true });
    const { setWidget, setStatus, notify } = h.context.ui;
    await h.command("on");
    const pending = h.run();
    await vi.advanceTimersByTimeAsync(0);
    const key = setWidget.mock.calls[0][0];
    expect(key).toMatch(/^pi-dankhole:compaction-retry:/);
    for (const seconds of [3, 2, 1]) {
      expect(setWidget).toHaveBeenLastCalledWith(key, [expect.stringContaining(`retry 1/1 via HTTP streaming (SSE) in ${seconds}s · Esc to cancel`)]);
      expect(h.transports()).toEqual(["auto"]);
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect((await pending).compaction).toBeDefined();
    expect(h.transports()).toEqual(["auto", "sse"]);
    expect(setWidget).toHaveBeenLastCalledWith(key, undefined);
    expect(setWidget.mock.calls.every(([id]: [string]) => id === key)).toBe(true);
    expect(setStatus).not.toHaveBeenCalled();
    expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("summary generated after retry"), "info");
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["escape", "off", "reset", "session_shutdown", "session_start"])("stops backoff and split work on %s", async reason => {
    vi.useFakeTimers();
    save({ recoveryDiagnostics: true });
    const h = fixture(fail(), success());
    h.pi.getSettings.mockReturnValue({ retry: { baseDelayMs: 3_000 } });
    Object.assign(h.context, { mode: "tui", hasUI: true });
    h.event.preparation.isSplitTurn = true;
    h.event.preparation.turnPrefixMessages = [...h.event.preparation.messagesToSummarize];
    await h.command("on");
    const pending = h.run();
    await vi.advanceTimersByTimeAsync(0);
    const { setWidget, notify } = h.context.ui;
    const key = setWidget.mock.calls[0][0];
    expect(setWidget).toHaveBeenLastCalledWith(key, [expect.stringContaining("SSE")]);
    if (reason === "escape") h.abort.abort();
    else if (reason === "off" || reason === "reset") await h.command(reason);
    else h.lifecycle.get(reason)({}, h.context);
    expect(setWidget).toHaveBeenLastCalledWith(key, undefined);
    expect(await pending).toEqual({ cancel: true });
    expect(vi.getTimerCount()).toBe(0);
    if (reason === "escape") expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("Compaction cancelled"), "info");
    expect(h.transports()).toEqual(["auto"]);
    expect(rows().at(-1).outcome).toBe("cancelled");
  });

  it("rejects empty, partial and aborted summaries rather than saving a file-list-only checkpoint", async () => {
    for (const response of [fauxAssistantMessage("  "), fauxAssistantMessage("partial", { stopReason: "length" }),
      fauxAssistantMessage("partial", { stopReason: "aborted" })]) {
      const h = fixture(response);
      await h.command("on");
      expect(await h.run()).toEqual({ cancel: true });
      expect(h.streamSimple).toHaveBeenCalledOnce();
    }
  });

  it("doesn't require a writable log directory or a working notification UI to recover", async () => {
    save({ recoveryDiagnostics: true });
    const h = fixture(fail(), success());
    writeFileSync(dirname(log), "not a directory");
    Object.assign(h.context, { mode: "tui", hasUI: true });
    h.context.ui.setWidget.mockImplementation(() => { throw new Error("Widget unavailable"); });
    h.context.ui.notify.mockImplementation(() => { throw new Error("UI unavailable"); });
    await h.command("on");
    expect((await h.run()).compaction).toBeDefined();
    expect(h.transports()).toEqual(["auto", "sse"]);
  });

  it("rotates diagnostics; losing the log cannot prevent successful recovery", async () => {
    save({ recoveryDiagnostics: true });
    const h = fixture(success(), fail(), success());
    await h.command("on");
    mkdirSync(dirname(log));
    writeFileSync(log, "x".repeat(512 * 1024));
    expect((await h.run()).compaction).toBeDefined();
    expect(existsSync(`${log}.previous`)).toBe(true);
    rmSync(dirname(log), { recursive: true });
    writeFileSync(dirname(log), "not a directory");
    expect((await h.run()).compaction).toBeDefined();
    expect(h.transports()).toEqual(["auto", "auto", "sse"]);
    expect(h.context.ui.notify).toHaveBeenCalledWith(expect.stringContaining("logging stopped"), "warning");
  });
});
