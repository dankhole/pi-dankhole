import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream, fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { type AgentSession, type ExtensionAPI, type ExtensionContext, SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStallMonitor, type ModelStallEvent } from "../../src/session/stall-watch.js";
import { resumeAgent, runAgent } from "../../src/workers/agent-runner.js";
import { isScopeModelsEnabled, setScopeModelsEnabled } from "../../src/workers/model-scope.js";
import type { AgentConfig } from "../../src/workers/types.js";
import { fakeStallMonitor } from "./helpers/fake-stall-monitor.js";
import { fauxModelBackend } from "./helpers/faux-model-backend.js";
import { registerFauxProvider } from "./helpers/pi-ai.js";

/** Real persisted sessions: reopen must continue history, not re-fork its parent. */
describe("worker reopen and model provenance (real sessions)", () => {
  let cwd: string;
  let agentDir: string;
  let previousAgentDir: string | undefined;
  let previousScope: boolean;
  let faux: ReturnType<typeof registerFauxProvider>;
  const sessions: AgentSession[] = [];
  const pi = { exec: async () => ({ code: 1, stdout: "", stderr: "" }) } as unknown as ExtensionAPI;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "worker-reopen-"));
    agentDir = join(cwd, "agent-home");
    previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    previousScope = isScopeModelsEnabled();
    setScopeModelsEnabled(false);
    faux = registerFauxProvider({ provider: "faux", models: [{ id: "faux-1", contextWindow: 200_000 }] });
    faux.setResponses(Array.from({ length: 8 }, () => () => fauxAssistantMessage([fauxText("done")])));
  });
  afterEach(() => {
    for (const session of sessions.splice(0)) session.dispose();
    faux.unregister();
    setScopeModelsEnabled(previousScope);
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(cwd, { recursive: true, force: true });
  });

  function context(parent: SessionManager): ExtensionContext {
    const model = faux.getModel();
    const backend = fauxModelBackend(model);
    const allowed = { ...model, provider: "allowed", id: "allowed-model" };
    backend.modelRegistry.getAll = () => [model, allowed];
    backend.modelRegistry.getAvailable = () => [model, allowed];
    backend.modelRegistry.find = (provider: string, id: string) => [model, allowed].find(candidate => candidate.provider === provider && candidate.id === id);
    backend.modelRegistry.runtime = backend.modelRuntime;
    return {
      cwd,
      model,
      modelRegistry: backend.modelRegistry,
      getSystemPrompt: () => "Inherited parent rules",
      isProjectTrusted: () => true,
      sessionManager: parent,
    } as unknown as ExtensionContext;
  }

  function userMessages(session: AgentSession): string[] {
    return session.messages.filter(message => message.role === "user").map(message =>
      typeof message.content === "string" ? message.content : message.content.map(block => block.type === "text" ? block.text : "").join(""),
    );
  }

  it("reopening injects neither repeated original nor newly added parent history", async () => {
    const parent = SessionManager.inMemory(cwd);
    parent.appendMessage({ role: "user", content: "ORIGINAL-PARENT-HISTORY", timestamp: Date.now() });
    const ctx = context(parent);
    const config: AgentConfig = {
      extensions: false, skills: false, builtinToolNames: [], inheritContext: true,
      persistSession: true, sessionDir: join(cwd, "sessions"),
    };
    const first = await runAgent(ctx, "Original task", { pi, config, onSessionCreated: session => { sessions.push(session); } });
    expect(first.failure).toBeUndefined();
    const initialUsers = userMessages(first.session);
    expect(initialUsers).toHaveLength(1);
    expect(initialUsers[0]).toContain("ORIGINAL-PARENT-HISTORY");
    const snapshot = join(cwd, "original-copy.jsonl");
    copyFileSync(first.session.sessionManager.getSessionFile()!, snapshot);
    parent.appendMessage({ role: "user", content: "NEW-PARENT-HISTORY", timestamp: Date.now() });

    await resumeAgent(first.session, "Continue the task", {});
    const reopened = await runAgent(ctx, "Continue the task", {
      pi, config, resumeSessionFile: snapshot,
      onSessionCreated: session => { sessions.push(session); },
    });

    expect(reopened.failure).toBeUndefined();
    // Pi 1.8 distinguishes the opened file from the directory to use for new sessions.
    expect(reopened.session.sessionManager.getSessionFile()).toBe(snapshot);
    expect(reopened.session.sessionManager.getCustomSessionDir()).toBe(config.sessionDir);
    const reopenedUsers = userMessages(reopened.session);
    expect(reopenedUsers).toEqual(userMessages(first.session));
    expect(reopenedUsers).toEqual([initialUsers[0], "Continue the task"]);
    expect(reopenedUsers.join("\n").match(/ORIGINAL-PARENT-HISTORY/g)).toHaveLength(1);
    expect(reopenedUsers.join("\n")).not.toContain("NEW-PARENT-HISTORY");
  });

  it("observes real AgentSession events on spawn and resume without leaving the old observer attached", async () => {
    const { monitor, watches } = fakeStallMonitor();
    const stallWatch = {
      monitor,
      target: { scope: "worker" as const, agentId: "real-session", description: "Observe real session" },
      managerLifetime: new AbortController().signal,
      onChange: vi.fn(),
    };
    const ctx = context(SessionManager.inMemory(cwd));
    const { session } = await runAgent(ctx, "Start", {
      pi, stallWatch, isolated: true, onSessionCreated: s => { sessions.push(s); },
      config: { extensions: false, skills: false, persistSession: false },
    });
    const firstEvents = watches[0].observe.mock.calls.length;
    await resumeAgent(session, "Continue", { stallWatch });
    expect(watches).toHaveLength(2);
    for (const watch of watches) {
      const events = watch.observe.mock.calls.map(([event]) => event.type);
      expect(events).toEqual(expect.arrayContaining(["agent_start", "turn_start", "context", "message_start", "message_update", "message_end", "agent_end"]));
      expect(watch.dispose).toHaveBeenCalledOnce();
    }
    expect(watches[0].observe).toHaveBeenCalledTimes(firstEvents);
    expect(watches[1].model?.()).toMatchObject({ provider: "faux", id: "faux-1" });
  });

  it.each(["recovery", "child abort", "manager teardown", "request preparation"] as const)("handles %s across a real worker request", async stop => {
    const parent = new AbortController();
    const managerLifetime = new AbortController();
    const preparing = Promise.withResolvers<void>();
    const prepared = Promise.withResolvers<void>();
    const started = Promise.withResolvers<AgentSession>();
    const firstUpdate = Promise.withResolvers<void>();
    const recoveryUpdate = Promise.withResolvers<void>();
    const earlyCollector = vi.fn();
    const stream = createAssistantMessageEventStream();
    const model = faux.getModel();
    const message = (text: string, stopReason: "pending" | "aborted") => ({
      ...fauxAssistantMessage(text, { stopReason }), provider: model.provider, model: model.id, api: model.api,
    });
    const events: ModelStallEvent[] = [];
    const monitor = createStallMonitor({
      emit(event) {
        events.push(event);
        if (stop === "recovery" && event.state === "recovered") parent.abort();
      },
      log: vi.fn(), status: vi.fn(),
    }, 1);
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const running = runAgent(context(SessionManager.inMemory(cwd)), "Start", {
      pi, signal: parent.signal, isolated: true,
      stallWatch: {
        monitor, target: { scope: "worker", agentId: "real-session", description: "Stop worker" },
        managerLifetime: managerLifetime.signal, onChange: vi.fn(),
      },
      config: { extensions: false, skills: false, persistSession: false },
      onSessionCreated(session) {
        sessions.push(session);
        session.subscribe(event => {
          if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
            earlyCollector(event.assistantMessageEvent.delta);
          }
        });
        session.agent.subscribe(event => {
          if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
            (event.assistantMessageEvent.delta === "first" ? firstUpdate : recoveryUpdate).resolve();
          }
        });
        const prepare = session.agent.prepareRequest;
        session.agent.prepareRequest = async (request, signal) => {
          // Simulate async routed compaction after turn_start, before transformContext.
          preparing.resolve();
          await prepared.promise;
          return prepare?.(request, signal);
        };
        session.agent.streamFunction = () => {
          started.resolve(session);
          return stream;
        };
      },
    });
    const earlyEnd = running.then(() => { throw new Error("Worker ended before entering its stream"); });
    const finishStream = () => {
      const error = message("first recovered", "aborted");
      stream.push({ type: "error", reason: "aborted", error });
      stream.end(error);
    };
    try {
      await Promise.race([preparing.promise, earlyEnd]);
      if (stop === "request preparation") {
        vi.advanceTimersByTime(5_000);
        expect(events).toEqual([]);
      }
      prepared.resolve();
      const session = await Promise.race([started.promise, earlyEnd]);
      stream.push({ type: "start", partial: message("", "pending") });
      stream.push({ type: "text_delta", contentIndex: 0, delta: "first", partial: message("first", "pending") });
      await firstUpdate.promise;
      vi.advanceTimersByTime(1_000);
      const [warning] = events;
      expect(warning).toMatchObject({ state: "stalled", scope: "worker" });
      if (stop === "child abort") {
        // Abort from inside the child, not via its parent or manager controller.
        session.extensionRunner.createContext().abort();
        expect(events).toEqual([warning, { ...warning, state: "ended" }]);
        expect(session.agent.signal?.aborted).toBe(true);
        expect(session.isIdle).toBe(false);
      } else if (stop === "manager teardown") {
        managerLifetime.abort();
        expect(events).toEqual([warning, { ...warning, state: "ended" }]);
        expect(session.isIdle).toBe(false);
        vi.advanceTimersByTime(10_000);
        expect(events).toHaveLength(2);
      } else if (stop === "recovery") {
        stream.push({ type: "text_delta", contentIndex: 0, delta: " recovered", partial: message("first recovered", "pending") });
        await recoveryUpdate.promise;
        expect(events).toEqual([warning, { ...warning, state: "recovered" }]);
        expect(parent.signal.aborted).toBe(true);
      }
      finishStream();
      const result = await running;
      if (stop === "recovery") {
        expect(earlyCollector.mock.calls).toEqual([["first"], [" recovered"]]);
        expect(result.responseText).toBe("first recovered");
      }
    } finally {
      prepared.resolve();
      finishStream();
      await running;
      vi.useRealTimers();
    }
  });

  it("allows an inherited object model but rejects explicit object and config selections", async () => {
    mkdirSync(join(cwd, ".pi"));
    writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ enabledModels: ["allowed/allowed-model"] }));
    setScopeModelsEnabled(true);
    const ctx = context(SessionManager.inMemory(cwd));
    const config: AgentConfig = { extensions: false, skills: false, builtinToolNames: [], persistSession: false };
    const inherited = await runAgent(ctx, "Inherited model", {
      pi, config, model: ctx.model, modelFromParams: false,
      onSessionCreated: session => { sessions.push(session); },
    });
    expect(inherited.failure).toBeUndefined();
    expect(inherited.session.model?.id).toBe("faux-1");
    await expect(runAgent(ctx, "Explicit object", { pi, config, model: ctx.model })).rejects.toThrow("Model not in scope");
    const forgedResult = await runAgent(ctx, "Explicit selector with forged provenance", {
      pi, config: { ...config, model: "faux/faux-1" }, modelFromParams: false,
      onSessionCreated: session => { sessions.push(session); },
    }).then(() => "accepted", error => error instanceof Error ? error.message : String(error));
    expect(forgedResult).toContain("Model not in scope");
  });
});
