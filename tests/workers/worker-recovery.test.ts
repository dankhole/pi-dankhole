import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { type AgentSession, type ExtensionAPI, type ExtensionContext, getAgentDir, SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { AgentManager } from "../../src/workers/agent-manager.js";
import { type RunOptions, resumeAgent, runAgent } from "../../src/workers/agent-runner.js";
import { AgentWidget } from "../../src/workers/ui/agent-widget.js";
import { workerRecoveryActivity } from "../../src/workers/worker-recovery.js";
import { hermeticDir } from "./helpers/boot-extension.js";
import { fauxModelBackend } from "./helpers/faux-model-backend.js";

const timeout = () => fauxAssistantMessage([], { stopReason: "error", errorMessage: "WebSocket idle timeout PRIVATE_ERROR" });
const done = () => fauxAssistantMessage("done");

// The real worker loader, SDK loop, retry policy, model projection and adapter.
// Only credentials, exec and the instance's provider stream are synthetic.
function boot(options: { retry?: boolean; delay?: number; api?: string; diagnostics?: boolean; virtual?: boolean } = {}) {
  const sandbox = hermeticDir();
  const sessions: AgentSession[] = [];
  onTestFinished(() => {
    for (const session of sessions) session.dispose();
    sandbox.restore();
  });
  const agentDir = getAgentDir();
  const settings = join(agentDir, "compact-tools.json");
  const log = join(agentDir, "diagnostics", "codex-recovery.jsonl");
  const save = (enabled: boolean) => writeFileSync(settings, JSON.stringify({ recoverModelRequests: enabled, recoveryDiagnostics: !!options.diagnostics }));
  save(true);
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({
    transport: "auto", retry: { enabled: options.retry ?? true, maxRetries: 2, baseDelayMs: options.delay ?? 1 }, compaction: { enabled: false },
  }));
  const faux = createFauxCore({ provider: "openai-codex", api: options.api ?? "openai-codex-responses", models: [{ id: "offline" }] });
  const model = faux.getModel();
  const selection = options.virtual ? { ...model, api: "pi-virtual", id: "route" } : model;
  const { modelRegistry, modelRuntime } = fauxModelBackend(selection, options.virtual ? [selection, model] : [model]);
  modelRuntime.resolveModel = async () => ({ model, thinkingLevel: "off" });
  modelRuntime.getPhysicalModel = () => model;
  const stream = vi.fn(faux.streamSimple);
  modelRuntime.streamSimple = modelRuntime.stream = stream;
  modelRegistry.runtime = modelRuntime;
  const ctx = {
    cwd: sandbox.dir, modelRegistry, model: selection, sessionManager: SessionManager.inMemory(sandbox.dir),
    isProjectTrusted: () => true, getSystemPrompt: () => "parent rules",
  } as unknown as ExtensionContext;
  const pi = { exec: async () => ({ code: 1, stdout: "", stderr: "" }) } as unknown as ExtensionAPI;
  const launch = (extra: Partial<RunOptions> = {}) => runAgent(ctx, "PRIVATE_TASK", {
    pi, isolated: true, config: { extensions: false, skills: false, persistSession: false, builtinToolNames: ["ls"] },
    ...extra,
    onSessionCreated(session) { sessions.push(session); extra.onSessionCreated?.(session); },
  });
  const transports = () => stream.mock.calls.map(([, , opts]) => opts?.transport);
  return { faux, launch, transports, stream, modelRuntime, save, log, cwd: sandbox.dir };
}

function widgetText(session: AgentSession, status: "running" | "completed") {
  const record = { session, id: "worker", description: "goal", status, startedAt: 1, completedAt: 2,
    lifetimeUsage: { input: 0, output: 0, cacheWrite: 0, cacheRead: 0, cost: 0 } };
  const widget = new AgentWidget({ listAgents: () => [record] } as unknown as AgentManager, new Map());
  let output = "";
  widget.setUICtx({ setStatus() {}, setWidget(_key, factory) {
    if (factory) output = factory({ terminal: { columns: 120 } }, { fg: (_, s) => s, bold: s => s }).render().join("\n");
  } });
  try { widget.update(); return output; } finally { widget.dispose(); }
}

describe("worker Codex request recovery", () => {
  it("uses only Pi's retries, keeps tool scope and usage, and reloads only user preferences on resume", async () => {
    const { faux, launch, transports, save, log, cwd } = boot();
    const tools = vi.fn();
    const usage = vi.fn();
    const progress: string[] = [];
    let worker: AgentSession;
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("ls", { path: "." }), { stopReason: "toolUse" }),
      () => { save(false); return timeout(); },
      () => { progress.push(widgetText(worker, "running")); return timeout(); },
      () => { progress.push(widgetText(worker, "running")); return done(); },
      timeout(), done(), timeout(), done(),
    ]);
    const { session, responseText, failure } = await launch({
      onSessionCreated: session => { worker = session; }, onToolActivity: tools, onAssistantUsage: usage,
    });
    expect(failure).toBeUndefined();
    expect(responseText).toBe("done");
    expect(session.getActiveToolNames()).toEqual(["ls"]);
    expect(tools.mock.calls.map(([event]) => event)).toEqual([{ type: "start", toolName: "ls" }, { type: "end", toolName: "ls" }]);
    expect(usage).toHaveBeenCalledTimes(4);
    expect(session.messages.filter(m => m.role === "user")).toHaveLength(1);
    expect(session.messages.filter(m => m.role === "toolResult")).toHaveLength(1);
    expect(transports()).toEqual(["auto", "auto", "sse", "sse"]);
    expect(progress[0]).toContain("Codex retry 1/2 · HTTP streaming");
    expect(progress[1]).toContain("Codex retry 2/2 · HTTP streaming");
    expect(progress.join("")).not.toContain("PRIVATE");
    expect(widgetText(session, "completed")).toContain("HTTP retry completed");
    writeFileSync(join(cwd, ".pi", "compact-tools.json"), JSON.stringify({ recoverModelRequests: true }));
    await resumeAgent(session, "Second", {});
    expect(workerRecoveryActivity(session)).toBeUndefined();
    save(true);
    await resumeAgent(session, "Third", {});
    expect(transports().slice(4)).toEqual(["auto", "auto", "auto", "sse"]);
    expect(existsSync(log)).toBe(false);
  });

  it("does not change a sibling sharing the runtime while the first worker is armed", async () => {
    const { faux, launch, transports, modelRuntime, stream } = boot();
    const ready = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    faux.setResponses([timeout(), done(), done()]);
    const first = launch({ onSessionCreated(session) {
      const previous = session.agent.transformContext;
      session.agent.transformContext = async (messages, signal) => {
        if (session.retryAttempt) { ready.resolve(); await release.promise; }
        return previous ? previous(messages, signal) : messages;
      };
    } });
    try {
      await Promise.race([ready.promise, first]);
      expect(modelRuntime.streamSimple).not.toBe(stream);
      const sibling = await launch();
      expect(sibling.responseText).toBe("done");
      expect(workerRecoveryActivity(sibling.session)).toBeUndefined();
    } finally { release.resolve(); await first; }
    expect(transports()).toEqual(["auto", "auto", "sse"]);
    expect(modelRuntime.streamSimple).toBe(stream);
  });

  it.each(["backoff", "stream"])("stops during %s without a stale switch or listener on reuse", async phase => {
    const { faux, launch, transports, stream, modelRuntime, log } = boot({ diagnostics: true, delay: phase === "backoff" ? 2500 : 1 });
    const controller = new AbortController();
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    onTestFinished(() => now.mockRestore());
    const waiting: (string | undefined)[] = [];
    faux.setResponses([timeout(), () => { controller.abort(); return done(); }]);
    const { session } = await launch({ signal: controller.signal, onSessionCreated(session) {
      session.subscribe(event => {
        if (event.type === "auto_retry_start") queueMicrotask(() => {
          if (phase !== "backoff") return;
          for (const elapsed of [0, 1000, 3000]) {
            now.mockReturnValue(elapsed);
            waiting.push(workerRecoveryActivity(session));
          }
          controller.abort();
        });
      });
    } });
    if (phase === "backoff") expect(waiting).toEqual(["Codex retry 1/2 in 3s", "Codex retry 1/2 in 2s", "Codex retry 1/2 in 0s"]);
    expect(workerRecoveryActivity(session)).toContain("retry cancelled");
    expect(transports()).toEqual(phase === "backoff" ? ["auto"] : ["auto", "sse"]);
    expect(modelRuntime.streamSimple).toBe(stream);
    faux.setResponses([done()]);
    expect((await resumeAgent(session, "New input", {})).text).toBe("done");
    expect(transports().at(-1)).toBe("auto");
    expect(workerRecoveryActivity(session)).toBeUndefined();
    const logged = readFileSync(log, "utf8");
    expect(logged).not.toContain("PRIVATE");
    expect(logged).not.toContain(session.sessionId);
    expect(logged.trim().split("\n").map(line => JSON.parse(line).event)).toEqual(phase === "backoff" ? ["cancelled"] : ["switch", "cancelled"]);
  });

  it("uses the assistant stop reason even if Pi calls the aborted retry successful", async () => {
    const { faux, launch } = boot();
    const native = vi.fn();
    faux.setResponses([timeout(), fauxAssistantMessage([], { stopReason: "aborted" })]);
    const { session } = await launch({ onSessionCreated(session) {
      session.subscribe(event => { if (event.type === "auto_retry_end") native(event.success); });
    } });
    expect(native).toHaveBeenCalledWith(true);
    expect(workerRecoveryActivity(session)).toBe("HTTP retry cancelled");
  });

  it("leaves a retry native when a worker extension edits earlier context at the failure boundary", async () => {
    const { faux, launch, transports, cwd } = boot();
    const path = join(cwd, "edit-context.ts");
    writeFileSync(path, `export default function editContext(pi) {
      pi.on("turn_end", (event, ctx) => {
        if (event.outcome !== "error") return;
        const user = ctx.sessionManager.getBranch().find(e => e.type === "message" && e.message.role === "user");
        return { entries: [{ type: "context_edit", targetId: user.id, replacement: { ...user.message, content: "Changed" } }] };
      });
    }`);
    faux.setResponses([timeout(), done()]);
    const { session } = await launch({ isolated: false, config: { extensions: [path], skills: false, persistSession: false, builtinToolNames: ["ls"] } });
    expect(session.sessionManager.getBranch().filter(entry => entry.type === "context_edit")).toHaveLength(2);
    expect(transports()).toEqual(["auto", "auto"]);
    expect(workerRecoveryActivity(session)).toBeUndefined();
  });

  it("never displays a malformed project retry budget", async () => {
    const { faux, launch, cwd } = boot();
    writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ retry: { maxRetries: "2\n" } }));
    let worker: AgentSession;
    let label: string | undefined;
    faux.setResponses([timeout(), () => { label = workerRecoveryActivity(worker); return done(); }]);
    await launch({ onSessionCreated(session) { worker = session; } });
    expect(label).toBe("Codex retry · HTTP streaming");
  });

  it.each(["disabled", "other API", "unrelated", "unsupported", "steering", "custom context", "virtual", "already SSE"])("keeps native behavior: %s", async scenario => {
    const { faux, launch, transports, modelRuntime, stream } = boot({
      retry: scenario !== "disabled", api: scenario === "other API" ? "other" : undefined, virtual: scenario === "virtual",
    });
    if (scenario === "unsupported") Object.defineProperty(modelRuntime, "streamSimple", { writable: false });
    faux.setResponses([scenario === "unrelated" ? fauxAssistantMessage([], { stopReason: "error", errorMessage: "503 busy" }) : timeout(), done()]);
    const { session, failure } = await launch({ onSessionCreated(session) {
      if (scenario === "already SSE") session.agent.transport = "sse";
      session.subscribe(event => {
        if (scenario === "steering" && event.type === "auto_retry_start") void session.steer("Change of plan");
        if (scenario === "custom context" && event.type === "turn_end" && event.message.role === "assistant" && event.message.stopReason === "error") {
          void session.sendCustomMessage({ customType: "test", content: "Change of plan", display: false }, { triggerTurn: false });
        }
      });
    } });
    expect(transports()).toEqual(scenario === "disabled" ? ["auto"] : scenario === "already SSE" ? ["sse", "sse"] : ["auto", "auto"]);
    expect(!!failure).toBe(scenario === "disabled");
    expect(workerRecoveryActivity(session)).toBeUndefined();
    expect(modelRuntime.streamSimple).toBe(stream);
  });

  it("leaves an exhausted run failed; a new prompt starts natively", async () => {
    const { faux, launch, transports } = boot();
    faux.setResponses([timeout(), timeout(), timeout(), done()]);
    const { session, failure } = await launch();
    expect(failure).toContain("WebSocket idle timeout");
    expect(workerRecoveryActivity(session)).toBe("HTTP retry failed");
    expect(transports()).toEqual(["auto", "sse", "sse"]);
    expect((await resumeAgent(session, "Continue", {})).text).toBe("done");
    expect(transports().at(-1)).toBe("auto");
    expect(workerRecoveryActivity(session)).toBeUndefined();
  });
});
