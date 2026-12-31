import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { type AgentSession, createAgentSession, DefaultResourceLoader, type ExtensionAPI, getAgentDir, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import registerDankhole from "../../src/index.js";
import { isRecoverableTransportError } from "../../src/session/recovery-policy.js";
import { registerRequestRecovery } from "../../src/session/request-recovery.js";
import { ctx, hermeticDir } from "../workers/helpers/boot-extension.js";
import { fauxModelBackend } from "../workers/helpers/faux-model-backend.js";

const failed = (errorMessage = "WebSocket idle timeout after 300000ms") => fauxAssistantMessage("PRIVATE_PARTIAL", { stopReason: "error", errorMessage });
const done = () => fauxAssistantMessage("PRIVATE_ANSWER");

async function boot(options: {
  recover?: boolean; diagnostics?: boolean; retries?: number; delay?: number; transport?: "auto" | "sse" | "websocket";
  otherProvider?: boolean; combined?: boolean; configure?: (pi: ExtensionAPI) => void;
} = {}) {
  const sandbox = hermeticDir({ settings: { worktreeIsolation: false, outputTranscript: false } });
  const agentDir = getAgentDir();
  vi.stubEnv("USERPROFILE", agentDir);
  vi.stubEnv("QUARTERDECK_STATE_HOME", agentDir);
  const onError = vi.fn();
  const ui = { ...ctx().ui, onTerminalInput: vi.fn(() => vi.fn()) };
  let active: AgentSession | undefined;
  onTestFinished(async () => {
    try {
      await active?.abort();
      await active?.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      expect(onError).not.toHaveBeenCalled();
    } finally {
      active?.dispose();
      vi.unstubAllEnvs();
      sandbox.restore();
    }
  });
  const path = join(agentDir, "compact-tools.json");
  const log = join(agentDir, "diagnostics", "codex-recovery.jsonl");
  writeFileSync(path, JSON.stringify({ recoverModelRequests: options.recover ?? true, recoveryDiagnostics: !!options.diagnostics }));
  const faux = createFauxCore({
    provider: options.otherProvider ? "other" : "openai-codex", api: "openai-codex-responses", models: [{ id: "offline-codex" }],
  });
  const model = faux.getModel();
  const { modelRuntime } = fauxModelBackend(model);
  const stream = vi.fn(faux.streamSimple);
  modelRuntime.streamSimple = stream;
  const cwd = sandbox.dir;
  const settingsManager = SettingsManager.inMemory({
    transport: options.transport ?? "auto", compaction: { enabled: false },
    retry: { enabled: options.retries !== 0, maxRetries: options.retries ?? 1, baseDelayMs: options.delay ?? 1 },
  });
  const tool = vi.fn(async () => ({ content: [{ type: "text" as const, text: "PRIVATE_TOOL_RESULT" }], details: {} }));
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager, noExtensions: true, noSkills: true, noThemes: true, noContextFiles: true, noPromptTemplates: true,
    extensionFactories: [pi => {
      if (options.combined) {
        pi.exec = async () => ({ stdout: "", stderr: "", code: 0, killed: false });
        registerDankhole(pi);
      } else registerRequestRecovery(pi);
      pi.registerTool({ name: "once", label: "Once", description: "Side effect counter", parameters: Type.Object({}), execute: tool });
      options.configure?.(pi);
    }],
  });
  await resourceLoader.reload();
  const sessionManager = SessionManager.inMemory(cwd);
  const { session } = await createAgentSession({ cwd, agentDir, model, modelRuntime, settingsManager, resourceLoader, sessionManager });
  active = session;
  await session.bindExtensions(options.combined ? { onError } : { onError, uiContext: ui, mode: "tui" });
  const transports = () => stream.mock.calls.map(([, , request]) => request?.transport);
  return { session, faux, ui, stream, transports, path, log, tool, sessionManager };
}

describe("Codex chat recovery through Pi 1.12", () => {
  it("works alongside the other package hooks and drops the saved opt-in on a real reload", async () => {
    const { session, faux, transports, stream, path, log } = await boot({ combined: true });
    faux.setResponses([failed(), done(), failed(), done()]);
    await session.prompt("First");
    writeFileSync(path, JSON.stringify({ recoverModelRequests: false, recoveryDiagnostics: true }));
    await session.reload();
    await session.prompt("Second");
    expect(transports()).toEqual(["auto", "sse", "auto", "auto"]);
    expect(session.modelRuntime.streamSimple).toBe(stream);
    expect(existsSync(log)).toBe(false);
  });

  it("changes only the native retry, preserves callbacks and reports the result without saving content", async () => {
    const header = vi.fn();
    const payload = vi.fn();
    const { session, faux, ui, stream, transports, log, sessionManager } = await boot({ diagnostics: true, configure: pi => {
      pi.on("before_provider_headers", event => { header(); event.headers["x-test"] = "PRIVATE_HEADER"; });
      pi.on("before_provider_request", () => { payload(); });
    } });
    faux.setResponses([failed("WebSocket closed (1006): PRIVATE_ERROR"), done(), done()]);
    await session.prompt("PRIVATE_PROMPT");
    expect(transports()).toEqual(["auto", "sse"]);
    expect(session.modelRuntime.streamSimple).toBe(stream);
    expect(sessionManager.getEntries().filter(entry => entry.type === "context_edit")).toHaveLength(1);
    const [model, context, options] = stream.mock.calls[1];
    expect(context.messages.filter(m => m.role === "user")).toHaveLength(1);
    expect(context.messages.some(m => m.role === "assistant")).toBe(false);
    expect(options?.signal).toBeInstanceOf(AbortSignal);
    // The faux provider doesn't assemble HTTP headers or payloads; invoke the
    // SDK's preserved callbacks on the captured retry options.
    expect(await options?.transformHeaders?.({})).toMatchObject({ "x-test": "PRIVATE_HEADER" });
    await options?.onPayload?.({}, model);
    expect(header).toHaveBeenCalledOnce();
    expect(payload).toHaveBeenCalledOnce();
    expect(ui.notify).toHaveBeenCalledWith(expect.stringContaining("HTTP streaming (SSE)"), "info");
    expect(ui.notify).toHaveBeenCalledWith(expect.stringContaining("retry completed"), "info");
    await session.prompt("Fresh prompt");
    expect(transports()).toEqual(["auto", "sse", "auto"]);
    const text = readFileSync(log, "utf8");
    expect(text).not.toContain("PRIVATE");
    expect(text).not.toContain(session.sessionId);
    const rows = text.trim().split("\n").map(line => JSON.parse(line));
    expect(rows).toMatchObject([{ scope: "chat", event: "switch" }, { operation: rows[0].operation, event: "completed" }]);
  });

  it("never reruns a tool and resets to the configured transport after a recovered tool call", async () => {
    const { session, faux, transports, tool, log } = await boot({ transport: "websocket" });
    const useTool = () => fauxAssistantMessage([fauxToolCall("once", {})], { stopReason: "toolUse" });
    faux.setResponses([useTool(), failed(), useTool(), done()]);
    await session.prompt("Run the two tool calls");
    expect(transports()).toEqual(["websocket", "websocket", "sse", "websocket"]);
    expect(tool).toHaveBeenCalledTimes(2);
    expect(existsSync(log)).toBe(false);
  });

  it("stops at Pi's budget and leaves the next prompt untouched even when logging fails", async () => {
    const { session, faux, transports, stream } = await boot({ retries: 2, diagnostics: true });
    writeFileSync(join(getAgentDir(), "diagnostics"), "not a directory");
    faux.setResponses([failed(), failed("read ECONNRESET"), failed(), done()]);
    await session.prompt("Interrupted");
    expect(transports()).toEqual(["auto", "sse", "sse"]);
    expect(session.modelRuntime.streamSimple).toBe(stream);
    await session.prompt("Manual retry");
    expect(transports()).toEqual(["auto", "sse", "sse", "auto"]);
  });

  it.each([
    { name: "extension off", options: { recover: false }, expected: ["auto", "auto"] },
    { name: "native retry off", options: { retries: 0 }, expected: ["auto"] },
    { name: "already SSE", options: { transport: "sse" as const }, expected: ["sse", "sse"] },
    { name: "other provider", options: { otherProvider: true }, expected: ["auto", "auto"] },
    { name: "provider overload", options: {}, error: "503 overloaded", expected: ["auto", "auto"] },
    { name: "request block", options: {}, error: "Codex error: Request blocked.", expected: ["auto"] },
    { name: "mixed permanent failure", options: {}, error: "Unauthorized: connection lost", expected: ["auto", "auto"] },
    { name: "invalid request", options: {}, error: "invalid_request_error: fetch failed", expected: ["auto", "auto"] },
    { name: "unknown model", options: {}, error: "404 model_not_found: connection lost", expected: ["auto", "auto"] },
    { name: "invalid data", options: {}, error: "422: connection lost", expected: ["auto", "auto"] },
  ])("stays native with $name", async ({ options, expected, error }) => {
    const { session, faux, transports, log, stream } = await boot({ ...options, diagnostics: true });
    faux.setResponses([failed(error), done()]);
    await session.prompt("Hello");
    expect(transports()).toEqual(expected);
    expect(session.modelRuntime.streamSimple).toBe(stream);
    expect(existsSync(log)).toBe(false);
  });

  it("does not mistake an extension omission and queued turn for a native retry", async () => {
    const { session, faux, transports } = await boot({ retries: 0, configure: pi => {
      pi.on("turn_end", event => {
        if (event.outcome === "error") return { entries: [{ type: "context_edit", targetId: event.messageEntryId, replacement: null }] };
      });
    } });
    // Pi first continues the edited context, then drains the queued follow-up.
    faux.setResponses([failed(), done(), done()]);
    let queued = false;
    session.subscribe(event => {
      if (!queued && event.type === "agent_end") { queued = true; void session.followUp("This is not a retry"); }
    });
    await session.prompt("Hello");
    expect(transports()).toEqual(["auto", "auto", "auto"]);
  });

  it("does not carry an omission across Esc during backoff to a settlement continuation", async () => {
    let continued = false;
    const { session, faux, transports } = await boot({ delay: 30_000, configure: pi => {
      pi.on("agent_before_settle", () => {
        if (!continued) { continued = true; return { continue: true }; }
      });
    } });
    session.subscribe(event => { if (event.type === "auto_retry_start") queueMicrotask(() => session.abortRetry()); });
    faux.setResponses([failed(), done()]);
    await session.prompt("Hello");
    expect(transports()).toEqual(["auto", "auto"]);
  });

  it.each(["user", "custom"])("does not apply a cancelled retry to a queued %s follow-up", async kind => {
    const { session, faux, transports, ui, log } = await boot({ delay: 30_000, diagnostics: true });
    session.subscribe(event => {
      if (event.type !== "auto_retry_start") return;
      queueMicrotask(async () => {
        if (kind === "user") await session.followUp("Later");
        else {
          await session.sendCustomMessage({ customType: "extra", content: "Later", display: false }, { deliverAs: "followUp" });
          const handle = ui.onTerminalInput.mock.calls[0][0];
          expect(handle("\x1b")).toBeUndefined();
        }
        session.abortRetry();
      });
    });
    faux.setResponses([failed(), done(), done()]);
    await session.prompt("Hello");
    expect(transports()).toEqual(["auto", "auto", "auto"]);
    expect(existsSync(log)).toBe(false);
  });

  it("uses the active response, not a model selection change, to report the outcome", async () => {
    const { session, faux, transports, log } = await boot({ diagnostics: true });
    faux.setResponses([failed(), async () => {
      await session.setModel({ ...faux.getModel(), id: "next-model" });
      return done();
    }]);
    await session.prompt("Hello");
    expect(transports()).toEqual(["auto", "sse"]);
    expect(readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line).event)).toEqual(["switch", "completed"]);
  });

  it("leaves a request with newly delivered steering on its original transport", async () => {
    const { session, faux, transports } = await boot();
    faux.setResponses([async () => { await session.steer("New direction"); return failed(); }, done()]);
    await session.prompt("Hello");
    expect(transports()).toEqual(["auto", "auto"]);
  });

  it("rejects a boundary-injected message even when the failed entry is omitted after agent_end", async () => {
    const { session, faux, transports } = await boot({ configure: pi => {
      pi.on("turn_end", event => {
        if (event.outcome === "error") return { entries: [{ type: "custom_message", customType: "extra", content: "new context", display: false }] };
      });
    } });
    faux.setResponses([failed(), done()]);
    await session.prompt("Hello");
    expect(transports()).toEqual(["auto", "auto"]);
  });

  it("does not intercept a separate registry call from another extension during retry preparation", async () => {
    let n = 0;
    const { session, faux, transports } = await boot({ configure: pi => {
      pi.on("session_start", () => {
        pi.on("context_with_system", async (_event, context) => {
          if (++n !== 2 || !context.model) return;
          await context.modelRegistry.streamSimple(context.model, { messages: [] }, {
            sessionId: context.sessionManager.getSessionId(), signal: context.signal, transport: "websocket",
            transformHeaders: headers => headers, onPayload: payload => payload,
          }).result();
        });
      });
    } });
    faux.setResponses([failed(), done(), done()]);
    await session.prompt("Hello");
    expect(transports()).toEqual(["auto", "websocket", "sse"]);
  });

  it("reads saved defaults on reload, detaches the old handlers and warns only once on an incompatible host", async () => {
    const { session, faux, transports, stream, ui, path } = await boot();
    Object.defineProperty(session.modelRuntime, "streamSimple", { writable: false });
    faux.setResponses([failed(), done(), failed(), done(), failed(), done()]);
    await session.prompt("First");
    await session.prompt("Second");
    expect(ui.notify).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("unavailable"), "warning");
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "reload" });
    Object.defineProperty(session.modelRuntime, "streamSimple", { writable: true });
    writeFileSync(path, JSON.stringify({ recoverModelRequests: false }));
    await session.extensionRunner.emit({ type: "session_start", reason: "reload" });
    await session.prompt("Third");
    expect(transports()).toEqual(Array(6).fill("auto"));
    expect(session.modelRuntime.streamSimple).toBe(stream);
  });

  it("cancels during backoff and does not carry over to the next request", async () => {
    const { session, faux, transports, stream, log } = await boot({ delay: 30_000, diagnostics: true });
    faux.setResponses([failed(), done()]);
    session.subscribe(event => { if (event.type === "auto_retry_start") queueMicrotask(() => void session.abort()); });
    await session.prompt("Stop");
    expect(transports()).toEqual(["auto"]);
    expect(existsSync(log)).toBe(false);
    await session.prompt("Fresh");
    expect(transports()).toEqual(["auto", "auto"]);
    expect(session.modelRuntime.streamSimple).toBe(stream);
  });

  it("cancels a switched stream using the same signal and records no successful recovery", async () => {
    const { session, faux, transports, stream, log } = await boot({ diagnostics: true });
    faux.setResponses([failed(), () => { void session.abort(); return done(); }, done()]);
    await session.prompt("Stop");
    expect(transports()).toEqual(["auto", "sse"]);
    expect(stream.mock.calls[1][2]?.signal?.aborted).toBe(true);
    expect(readFileSync(log, "utf8")).toContain('"event":"cancelled"');
    expect(session.modelRuntime.streamSimple).toBe(stream);
    await session.prompt("Fresh");
    expect(transports()).toEqual(["auto", "sse", "auto"]);
  });
});

describe("transport failure selection", () => {
  it("accepts explicit connection failures and interrupted streams only", () => {
    for (const reason of ["WebSocket idle timeout after 300000ms", "WebSocket error", "read ECONNRESET", "read ECONNABORTED", "fetch failed", "Stream was interrupted", "Codex stream ended without a stop reason", "socket hang up"]) {
      expect(isRecoverableTransportError(reason), reason).toBe(true);
    }
    for (const reason of ["", "WebSocket closed: Request blocked", "WebSocket closed 1008", "WebSocket closed 1009", "WebSocket closed (4001)", "403: connection lost", "usage_limit_exceeded: fetch failed", "Request timeout: quota exceeded", "AbortError: read ECONNRESET", "request_aborted: read ECONNABORTED", "Invalid API key: WebSocket error", "fetch failed: self-signed certificate in certificate chain (SELF_SIGNED_CERT_IN_CHAIN)", "429: retry later", "server busy", "context length exceeded"]) {
      expect(isRecoverableTransportError(reason), reason).toBe(false);
    }
  });
});
