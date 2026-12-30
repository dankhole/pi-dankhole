import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { type AgentSession, createAgentSession, DefaultResourceLoader, getAgentDir, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { registerProviderTrace } from "../../src/session/provider-trace.js";
import type * as Runner from "../../src/workers/agent-runner.js";
import { runAgent } from "../../src/workers/agent-runner.js";
import registerWorkers from "../../src/workers/index.js";
import { hermeticDir } from "../workers/helpers/boot-extension.js";
import { fauxModelBackend } from "../workers/helpers/faux-model-backend.js";

vi.mock("../../src/workers/agent-runner.js", async () => ({
  ...await vi.importActual<typeof Runner>("../../src/workers/agent-runner.js"), runAgent: vi.fn(),
}));

const blocked = () => fauxAssistantMessage([], { stopReason: "error", errorMessage: "Codex error: Request blocked." });

// Pi's real parent loop owns context, errors, custom messages and settlement.
// Only the child runner and provider are synthetic; no provider is registered globally.
async function boot() {
  const sandbox = hermeticDir({ settings: { outputTranscript: false, worktreeIsolation: false } });
  const agentDir = getAgentDir();
  vi.stubEnv("USERPROFILE", agentDir);
  vi.stubEnv("QUARTERDECK_STATE_HOME", agentDir);
  const onError = vi.fn();
  const completed = vi.fn();
  const sent = vi.fn();
  const finish: (() => void)[] = [];
  let active: AgentSession | undefined;
  onTestFinished(async () => {
    try {
      for (const done of finish) done();
      await active?.abort();
      await active?.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      expect(onError).not.toHaveBeenCalled();
    } finally {
      active?.dispose();
      vi.mocked(runAgent).mockReset();
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      sandbox.restore();
    }
  });
  vi.mocked(runAgent).mockImplementation((_context, _prompt, options) => new Promise(resolve => {
    const session = { dispose: vi.fn(), messages: [] } as unknown as AgentSession;
    options.onSessionCreated?.(session);
    finish.push(() => resolve({ responseText: "PRIVATE_WORKER", session, aborted: false, steered: false }));
  }));

  const faux = createFauxCore({ provider: "openai-codex", api: "openai-codex-responses", models: [{ id: "offline-codex" }] });
  const model = faux.getModel();
  const { modelRuntime } = fauxModelBackend(model);
  // The faux provider doesn't build a payload. Exercise Pi's actual preflight hook before each stream.
  modelRuntime.stream = modelRuntime.streamSimple = async (...args: Parameters<typeof faux.streamSimple>) => {
    await args[2]?.onPayload?.({ input: [], stream: true, store: false }, args[0]);
    return faux.streamSimple(...args);
  };
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } });
  const cwd = sandbox.dir;
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    extensionFactories: [pi => {
      vi.spyOn(pi, "exec").mockResolvedValue({ stdout: "", stderr: "", code: 0, killed: false });
      pi.events.on("subagents:completed", completed);
      const send = pi.sendMessage.bind(pi);
      vi.spyOn(pi, "sendMessage").mockImplementation((message, options) => { sent(); send(message, options); });
      registerWorkers(pi);
      registerProviderTrace(pi);
    }],
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({ cwd, agentDir, model, modelRuntime, settingsManager, resourceLoader, sessionManager: SessionManager.inMemory(cwd) });
  active = session;
  await session.bindExtensions({ onError });
  await session.prompt("/provider-trace on");
  function trace() {
    const text = readFileSync(join(agentDir, "diagnostics", "codex-provider.jsonl"), "utf8");
    expect(text).not.toContain("PRIVATE");
    return text.trim().split("\n").map(line => JSON.parse(line));
  }
  return { session, faux, finish, completed, sent, trace };
}

describe("repeated Codex blocks through the Pi host", () => {
  it.each([
    { withWorkers: false, recovery: "Continue" },
    { withWorkers: true, recovery: "Continue" },
    { withWorkers: true, recovery: "/agents recover check" },
  ])("waits after two blocks (workers: $withWorkers, recovery: $recovery)", async ({ withWorkers, recovery }) => {
    const { session, faux, finish, completed, sent, trace } = await boot();
    const launch = (description: string) => fauxToolCall("Agent", { description, prompt: "PRIVATE_TASK", run_in_background: true });
    faux.setResponses([
      ...(withWorkers ? [fauxAssistantMessage([launch("early"), launch("late")], { stopReason: "toolUse" })] : []),
      blocked(), blocked(), fauxAssistantMessage("Recovered"), fauxAssistantMessage("Handled notification"),
    ]);
    await session.prompt("PRIVATE_REQUEST");
    if (withWorkers) {
      await vi.waitFor(() => expect(finish).toHaveLength(2));
      finish[0]();
      await vi.waitFor(() => {
        expect(faux.state.callCount).toBe(3);
        expect(session.isIdle).toBe(true);
      });
      finish[1]();
      await vi.waitFor(() => expect(completed).toHaveBeenCalledTimes(2));
      expect(sent).toHaveBeenCalledTimes(1);
    } else {
      await session.prompt("Try again");
      expect(sent).not.toHaveBeenCalled();
    }
    const rows = trace();
    expect(rows.filter(row => row.finalBlocked)).toHaveLength(2);
    expect(rows.at(-1)).toMatchObject({ result: "error", worker: {
      trigger: withWorkers ? "notification" : "user", startedByNotification: withWorkers,
      launches: withWorkers ? 2 : 0, notifications: withWorkers ? 1 : 0,
    } });
    expect(faux.state.callCount).toBe(withWorkers ? 3 : 2);
    await session.prompt("/agents recover");
    expect(faux.state.callCount).toBe(withWorkers ? 3 : 2);
    await session.prompt(recovery);
    if (withWorkers) await vi.waitFor(() => expect(sent).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => {
      expect(session.isIdle).toBe(true);
      expect(trace()[rows.length]).toMatchObject({ result: "stop", worker: { startedByNotification: recovery === "/agents recover check" } });
    });
    const recovered = trace().slice(rows.length);
    const normalResume = withWorkers && recovery === "Continue";
    expect(faux.state.callCount).toBe(rows.length + (normalResume ? 2 : 1));
    expect(recovered.map(row => [row.worker.trigger, row.result])).toEqual(normalResume
      ? [["user", "stop"], ["notification", "stop"]]
      : [[withWorkers ? "notification" : "user", "stop"]]);
    expect(session.messages.filter(m => m.role === "custom" && m.customType === "subagent-notification")).toHaveLength(withWorkers ? 2 : 0);
  });
});
