import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { contentText, createFauxCore, fauxAssistantMessage, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import { type AgentSession, createAgentSession, DefaultResourceLoader, getAgentDir, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { registerCompactionRecovery } from "../../src/session/compaction-recovery.js";
import { ctx, hermeticDir } from "../workers/helpers/boot-extension.js";
import { fauxModelBackend } from "../workers/helpers/faux-model-backend.js";

const timeout = () => fauxAssistantMessage([], { stopReason: "error", errorMessage: "WebSocket idle timeout after 300000ms" });
const files = { readFiles: ["spec.md"], modifiedFiles: ["result.ts"] };
const userTexts = ({ messages }: TranscriptContext) => messages.filter(m => m.role === "user").map(m => contentText(m.content));

async function boot(options: { saved?: boolean; diagnostics?: boolean; delay?: number } = {}) {
  const sandbox = hermeticDir();
  const agentDir = getAgentDir();
  vi.stubEnv("USERPROFILE", agentDir);
  const onError = vi.fn();
  let active: AgentSession | undefined;
  onTestFinished(async () => {
    try {
      await active?.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      expect(onError).not.toHaveBeenCalled();
    } finally {
      active?.dispose();
      vi.unstubAllEnvs();
      sandbox.restore();
    }
  });

  const path = join(agentDir, "compact-tools.json");
  const log = join(agentDir, "diagnostics", "codex-compaction.jsonl");
  if (options.saved !== undefined) {
    writeFileSync(path, JSON.stringify({ recoverCompactions: options.saved, recoveryDiagnostics: options.diagnostics }));
  }
  // Use the Codex identifiers without registering a global provider or dispatching to its transport.
  const faux = createFauxCore({
    provider: "openai-codex", api: "openai-codex-responses", models: [{ id: "offline-codex", contextWindow: 100_000 }],
  });
  const model = faux.getModel();
  const { modelRuntime } = fauxModelBackend(model);
  const stream = vi.fn(faux.streamSimple);
  modelRuntime.stream = stream;
  modelRuntime.streamSimple = stream;
  const cwd = sandbox.dir;
  const settingsManager = SettingsManager.inMemory({
    transport: "auto", httpIdleTimeoutMs: 300_000,
    retry: { enabled: true, maxRetries: 1, baseDelayMs: options.delay ?? 1 },
    compaction: { enabled: true, keepRecentTokens: 64, reserveTokens: 1_024 },
  });
  const sessionManager = SessionManager.inMemory(cwd);
  const identity = { api: model.api, provider: model.provider, model: model.id };
  sessionManager.appendMessage({ role: "user", content: "Implement the old request", timestamp: 1 });
  const tools = [fauxToolCall("read", { path: "spec.md" }), fauxToolCall("write", { path: "result.ts", content: "done" })];
  sessionManager.appendMessage({ ...fauxAssistantMessage(tools, { stopReason: "toolUse" }), ...identity });
  for (const tool of tools) {
    sessionManager.appendMessage({ role: "toolResult", toolCallId: tool.id, toolName: tool.name, content: [], isError: false, timestamp: Date.now() });
  }
  sessionManager.appendMessage({ ...fauxAssistantMessage("Implemented"), ...identity });
  // Keep this whole turn; the recorded usage triggers Pi's pre-prompt threshold check, not a split summary.
  const kept = sessionManager.appendMessage({ role: "user", content: "Keep this recent request. ".repeat(20), timestamp: Date.now() });
  const answer = fauxAssistantMessage("Recent answer");
  sessionManager.appendMessage({ ...answer, ...identity, usage: { ...answer.usage, input: 99_500, totalTokens: 99_500 } });

  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager, extensionFactories: [registerCompactionRecovery],
    noExtensions: true, noSkills: true, noThemes: true, noContextFiles: true, noPromptTemplates: true,
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({ cwd, agentDir, model, modelRuntime, resourceLoader, settingsManager, sessionManager, noTools: "all" });
  active = session;
  const ui = ctx().ui;
  await session.bindExtensions({ onError, uiContext: ui, mode: "tui" });
  const checkpoints = () => sessionManager.getEntries().filter(entry => entry.type === "compaction");
  const messages = () => sessionManager.getEntries().filter(entry => entry.type === "message");
  const transports = () => stream.mock.calls.map(([, , options]) => options?.transport ?? "auto");
  return { session, model, faux, stream, kept, checkpoints, messages, transports, ui, path, log };
}

describe("compaction recovery on the Pi host", () => {
  it("retries only the manual summary over SSE and commits the successful usage and file operations once", async () => {
    const { session, model, faux, stream, kept, checkpoints, messages, transports } = await boot();
    const before = messages();
    await session.prompt("/compaction-recovery on");
    faux.setResponses([timeout(), fauxAssistantMessage("Recovered checkpoint")]);
    const result = await session.compact("Preserve the acceptance criteria");

    expect(transports()).toEqual(["auto", "sse"]);
    for (const [target, context, options] of stream.mock.calls) {
      expect(target).toEqual(model);
      expect(options).toMatchObject({ timeoutMs: 300_000, cacheRetention: "none" });
      const prompts = userTexts(context);
      expect(prompts).toEqual([expect.stringContaining("Additional focus: Preserve the acceptance criteria")]);
      expect(prompts[0]).toContain("Implement the old request");
      expect(prompts[0]).not.toContain("Keep this recent request");
    }
    expect(messages()).toEqual(before);
    const { usage } = await stream.mock.results[1].value.result();
    expect(usage.output).toBeGreaterThan(0);
    expect(result.usage).toEqual(usage);
    expect(checkpoints()).toMatchObject([{
      fromHook: true, firstKeptEntryId: kept, summary: expect.stringContaining("Recovered checkpoint"), usage, details: files,
    }]);
  });

  it.each(["on", "off"])("carries structured file lists into the next checkpoint with recovery %s", async mode => {
    const { session, faux, checkpoints, transports } = await boot();
    await session.prompt("/compaction-recovery on");
    faux.setResponses([fauxAssistantMessage("First checkpoint"), fauxAssistantMessage("One more answer"), fauxAssistantMessage("Second checkpoint")]);
    await session.compact();
    await session.prompt(`/compaction-recovery ${mode}`);
    await session.prompt("More recent context. ".repeat(20));
    await session.compact();
    expect(transports()).toEqual(["auto", "auto", "auto"]);
    expect(checkpoints()).toMatchObject([
      { fromHook: true, details: files },
      { fromHook: mode === "on", details: files, summary: expect.stringContaining("<modified-files>\nresult.ts\n</modified-files>") },
    ]);
  });

  it("keeps native compaction and retry when only diagnostics are enabled", async () => {
    const { session, faux, checkpoints, transports, ui, log } = await boot({ saved: false, diagnostics: true });
    faux.setResponses([timeout(), fauxAssistantMessage("Native checkpoint")]);
    await session.compact();
    expect(transports()).toEqual(["auto", "auto"]);
    expect(checkpoints()).toMatchObject([{ fromHook: false, details: files }]);
    expect(ui.setWidget).not.toHaveBeenCalled();
    expect(existsSync(log)).toBe(false);
  });

  it("resets a session override and reads updated saved settings on a host reload", async () => {
    const { session, faux, checkpoints, transports, ui, path, log } = await boot();
    await session.prompt("/compaction-recovery off");
    writeFileSync(path, JSON.stringify({ recoverCompactions: true, recoveryDiagnostics: true }));
    await session.reload();
    await session.prompt("/compaction-recovery status");
    expect(ui.notify).toHaveBeenLastCalledWith(expect.stringContaining("saved default: on; session override: none"), "info");
    expect(existsSync(log)).toBe(false);
    faux.setResponses([timeout(), fauxAssistantMessage("Recovered checkpoint")]);
    await session.compact();
    expect(transports()).toEqual(["auto", "sse"]);
    expect(checkpoints()).toMatchObject([{ fromHook: true, details: files }]);
    expect(existsSync(log)).toBe(true);
  });

  it("cancels the host's pending retry from the countdown without issuing another request", async () => {
    const { session, faux, checkpoints, transports, ui } = await boot({ saved: true, delay: 30_000 });
    const countdown = Promise.withResolvers<void>();
    ui.setWidget.mockImplementationOnce(() => countdown.resolve());
    faux.setResponses([timeout(), fauxAssistantMessage("Unexpected retry")]);
    const pending = session.compact();
    await countdown.promise;
    session.abortCompaction();
    await expect(pending).rejects.toThrow("Compaction cancelled");
    const [key, text] = ui.setWidget.mock.calls[0];
    expect(text).toEqual([expect.stringContaining("Esc to cancel")]);
    expect(ui.setWidget).toHaveBeenLastCalledWith(key, undefined);
    expect(ui.notify).toHaveBeenLastCalledWith(expect.stringContaining("cancelled"), "info");
    expect(transports()).toEqual(["auto"]);
    expect(checkpoints()).toEqual([]);
    expect(session.isIdle).toBe(true);
  });

  it("recovers automatic threshold compaction before forwarding the new prompt exactly once", async () => {
    const { session, faux, stream, checkpoints, transports, log } = await boot({ saved: true });
    faux.setResponses([timeout(), fauxAssistantMessage("Automatic checkpoint"), fauxAssistantMessage("Fresh answer")]);
    await session.prompt("New question");

    expect(transports()).toEqual(["auto", "sse", "auto"]);
    expect(stream.mock.calls.map(([, context]) => userTexts(context).includes("New question"))).toEqual([false, false, true]);
    expect(checkpoints()).toMatchObject([{ fromHook: true, summary: expect.stringContaining("Automatic checkpoint"), details: files }]);
    expect(existsSync(log)).toBe(false);
  });

  it.each(["exhausted retry", "truncated summary", "cancellation"])("stops on %s without a checkpoint or a native second pass", async scenario => {
    const { session, faux, stream, checkpoints, messages, transports, ui } = await boot();
    const before = messages();
    await session.prompt("/compaction-recovery on");
    faux.setResponses([timeout(), () => {
      if (scenario === "exhausted retry") return timeout();
      if (scenario === "truncated summary") return fauxAssistantMessage("Incomplete", { stopReason: "length" });
      session.abortCompaction();
      return fauxAssistantMessage("Too late");
    }, fauxAssistantMessage("Native fallthrough must not be used")]);

    await expect(session.compact()).rejects.toThrow("Compaction cancelled");
    expect(transports()).toEqual(["auto", "sse"]);
    if (scenario === "cancellation") expect(stream.mock.calls[1][2]?.signal?.aborted).toBe(true);
    expect(checkpoints()).toEqual([]);
    expect(ui.setWidget).toHaveBeenLastCalledWith(expect.stringContaining("compaction-retry"), undefined);
    expect(messages()).toEqual(before);
    expect(session.isIdle).toBe(true);
  });
});
