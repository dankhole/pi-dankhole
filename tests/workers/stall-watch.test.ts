import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createAssistantMessageEventStream, fauxAssistantMessage, type SimpleStreamOptions, type StopReason } from "@earendil-works/pi-ai";
import { type AgentSession, createAgentSession, DefaultResourceLoader, getAgentDir, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStallMonitor, MODEL_CALL_ENTRY, MODEL_STALL_EVENT, type ModelCallEntry, type ModelStallEvent, registerStallWatch } from "../../src/session/stall-watch.js";
import { ctx, type Hermetic, hermeticDir, makePi } from "./helpers/boot-extension.js";
import { fauxModelBackend } from "./helpers/faux-model-backend.js";
import { registerFauxProvider } from "./helpers/pi-ai.js";

const MAIN = { scope: "main" } as const;
const WORKER = { scope: "worker", agentId: "test-worker", description: "worker-description-must-not-leak" } as const;
const MODEL = { provider: "test-provider", id: "test-model" };
const TURN = { type: "turn_start" };
const CONTEXT = { type: "context" };
const ASSISTANT = {
  role: "assistant", provider: MODEL.provider, model: MODEL.id, responseId: "response-123",
  content: [{ type: "text", text: "private reply" }], errorMessage: "private error",
};
const START = { type: "message_start", message: ASSISTANT };
const UPDATE = { type: "message_update", message: ASSISTANT };
const END = { type: "message_end", message: { ...ASSISTANT, stopReason: "stop" } };
const START_TIME = 1_000_000;

function monitorHarness(threshold?: number) {
  vi.useFakeTimers();
  vi.setSystemTime(START_TIME);
  const emit = vi.fn<(event: ModelStallEvent) => void>();
  const status = vi.fn<(text: string | undefined) => void>();
  const log = vi.fn<(entry: ModelCallEntry) => void>();
  const monitor = createStallMonitor({ emit, status, log }, threshold);
  return { monitor, emit, status, log, events: () => emit.mock.calls.map(([event]) => event) };
}

const advance = (ms: number) => vi.advanceTimersByTime(ms);
const nextTask = () => new Promise<void>(resolve => setImmediate(resolve));

afterEach(() => { vi.useRealTimers(); });

describe("model stall monitor", () => {
  it("warns at the default threshold and updates one status while silent", () => {
    const { monitor, emit, status } = monitorHarness();
    const run = monitor.watch(MAIN);
    run.observe(CONTEXT);
    advance(119_999);
    run.observe(START); // An open stream supplies metadata, but no output.
    expect(emit).not.toHaveBeenCalled();
    advance(1);
    expect(emit).toHaveBeenCalledExactlyOnceWith({
      version: 1, scope: "main", state: "stalled", stallId: expect.any(String),
      phase: "first_output", silentSince: START_TIME, thresholdMs: 120_000, provider: MODEL.provider, model: MODEL.id,
    });
    expect(status).toHaveBeenLastCalledWith("main: no output 2m · Esc to stop");
    advance(59_999);
    expect(status).toHaveBeenCalledOnce();
    advance(1);
    expect(status).toHaveBeenLastCalledWith("main: no output 3m · Esc to stop");
    expect(emit).toHaveBeenCalledOnce();
    run.dispose();
    expect(status).toHaveBeenLastCalledWith(undefined);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not warn during a long stream whose assistant updates keep arriving", () => {
    const { monitor, emit, log } = monitorHarness(5);
    const run = monitor.watch(MAIN);
    run.observe(CONTEXT);
    run.observe(START);
    for (let i = 0; i < 12; i++) {
      advance(4_000);
      run.observe(UPDATE);
    }
    run.observe(END);
    expect(emit).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled(); // More than 30 seconds total, but no long gap.
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not treat user messages, tool execution, or retry backoff as model activity", () => {
    const { monitor, emit, log } = monitorHarness(5);
    const run = monitor.watch(MAIN);
    run.observe({ type: "message_start", message: { role: "user", content: "private prompt" } });
    advance(60_000);
    run.observe(CONTEXT);
    run.observe(START);
    run.observe({ type: "message_end", message: { ...ASSISTANT, stopReason: "toolUse" } });
    run.observe({ type: "tool_execution_start" });
    advance(60_000);
    run.observe({ type: "tool_execution_end" });
    run.observe({ type: "turn_end" });
    run.observe(CONTEXT);
    run.observe({ type: "message_end", message: { ...ASSISTANT, stopReason: "error" } });
    run.observe({ type: "agent_end" });
    run.observe({ type: "auto_retry_start" });
    advance(60_000);
    expect(emit).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    run.observe(CONTEXT);
    advance(5_000);
    expect(emit).toHaveBeenCalledOnce();
    run.dispose();
  });

  it("pairs each episode, distinguishing fresh output from a terminal message", () => {
    const { monitor, events, status, log } = monitorHarness(30);
    const onChange = vi.fn();
    const run = monitor.watch(WORKER, { model: () => MODEL, onChange });
    run.observe(CONTEXT);
    run.observe({ type: "message_start", message: { role: "user", content: "private prompt" } });
    advance(31_000);
    run.observe(START);
    expect(events()).toHaveLength(1);
    run.observe(UPDATE);
    advance(2_000);
    run.observe(UPDATE);
    advance(30_000);
    run.observe(END);
    run.observe({ type: "agent_end" });
    run.dispose();
    run.dispose();
    const [first, recovery, second, ended] = events();
    expect(events()).toHaveLength(4);
    expect(recovery).toEqual({ ...first, state: "recovered" });
    expect(ended).toEqual({ ...second, state: "ended" });
    expect(first).toMatchObject({ phase: "first_output", agentId: WORKER.agentId, silentSince: START_TIME });
    expect(second).toMatchObject({ phase: "streaming", agentId: WORKER.agentId, silentSince: START_TIME + 33_000 });
    expect(second.stallId).not.toBe(first.stallId);
    expect(onChange.mock.calls).toEqual([
      [{ phase: "first_output", silentSince: START_TIME }], [undefined],
      [{ phase: "streaming", silentSince: START_TIME + 33_000 }], [undefined],
    ]);
    expect(status).toHaveBeenLastCalledWith(undefined);
    expect(log).toHaveBeenCalledExactlyOnceWith({
      scope: "worker", agentId: WORKER.agentId, provider: MODEL.provider, model: MODEL.id,
      startedAt: START_TIME, firstOutputAt: START_TIME + 31_000, longestGapMs: 31_000,
      durationMs: 63_000, stopReason: "stop", stalled: true, responseId: "response-123",
    });
    expect(JSON.stringify([events(), log.mock.calls])).not.toMatch(/private prompt|private reply|private error|worker-description-must-not-leak/);
  });

  it.each(["aborted", "error"])("ends silence when Pi synthesizes a terminal %s message start", stopReason => {
    const { monitor, events, log, status } = monitorHarness(10);
    const run = monitor.watch(MAIN);
    run.observe(CONTEXT);
    advance(30_000);
    const terminal = { ...ASSISTANT, stopReason };
    run.observe({ type: "message_start", message: terminal });
    run.observe({ type: "message_end", message: terminal });
    run.observe({ type: "agent_end" });
    const [warning] = events();
    expect(events()).toEqual([warning, { ...warning, state: "ended" }]);
    expect(log.mock.calls[0][0]).toMatchObject({ stopReason, firstOutputAt: undefined, longestGapMs: 30_000 });
    expect(status).toHaveBeenLastCalledWith(undefined);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("aggregates main and worker warnings and removes only the resolved target", () => {
    const { monitor, status } = monitorHarness(10);
    const main = monitor.watch(MAIN);
    const worker = monitor.watch(WORKER);
    main.observe(CONTEXT);
    advance(2_000);
    worker.observe(CONTEXT);
    advance(10_000);
    expect(status).toHaveBeenLastCalledWith("main + 1 worker: no output 12s · Esc; /agents, x twice");
    main.observe(END);
    expect(status).toHaveBeenLastCalledWith("worker-desc…: no output 10s · /agents, x twice");
    const secondWorker = monitor.watch({ ...WORKER, agentId: "another-worker" });
    secondWorker.observe(CONTEXT);
    advance(10_000);
    expect(status).toHaveBeenLastCalledWith("2 workers: no output 20s · /agents, x twice");
    worker.dispose();
    secondWorker.dispose();
    expect(status).toHaveBeenLastCalledWith(undefined);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reports thinking only while thinking was the latest output", () => {
    const { monitor, events, status } = monitorHarness(1);
    const onChange = vi.fn();
    const run = monitor.watch(MAIN, { onChange });
    run.observe(CONTEXT);
    run.observe({ ...UPDATE, assistantMessageEvent: { type: "thinking_delta" } });
    advance(1_000);
    expect(status).toHaveBeenLastCalledWith("main: no output 1s · Esc to stop · may still be thinking");
    expect(events()[0]).toMatchObject({ thinking: true, phase: "streaming" });
    expect(onChange).toHaveBeenLastCalledWith({ thinking: true, phase: "streaming", silentSince: START_TIME });
    run.observe({ ...UPDATE, assistantMessageEvent: { type: "text_delta" } });
    advance(1_000);
    expect(events()[1]).toMatchObject({ thinking: true, state: "recovered" });
    expect(events()[2]).not.toHaveProperty("thinking");
    expect(status).toHaveBeenLastCalledWith("main: no output 1s · Esc to stop");
    run.dispose();
  });

  it("delivers a stall to every subscriber before its reentrant ending", () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const listener = vi.fn();
    const monitor = createStallMonitor({
      emit(event) {
        if (event.state === "stalled") controller.abort();
        listener(event.state);
      },
      status: vi.fn(), log: vi.fn(),
    }, 1);
    const run = monitor.watch(MAIN);
    run.observe({ ...CONTEXT, signal: controller.signal });
    advance(1_000);
    expect(listener.mock.calls).toEqual([["stalled"], ["ended"]]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("isolates failures in event, status, log, and observer callbacks", () => {
    vi.useFakeTimers();
    const failure = vi.fn(() => { throw new Error("sink failed"); });
    const monitor = createStallMonitor({ emit: failure, status: failure, log: failure }, 30);
    const run = monitor.watch(MAIN, { onChange: failure });
    run.observe(CONTEXT);
    expect(() => advance(30_000)).not.toThrow();
    expect(() => run.observe(END)).not.toThrow();
    expect(failure).toHaveBeenCalledTimes(7);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not schedule any watchdog or status timer when disabled", () => {
    const { monitor, emit, status, log } = monitorHarness(0);
    const run = monitor.watch(MAIN);
    run.observe(CONTEXT);
    expect(vi.getTimerCount()).toBe(0);
    advance(40_000);
    run.observe(UPDATE);
    expect(vi.getTimerCount()).toBe(0);
    advance(40_000);
    run.observe(END);
    expect(emit).not.toHaveBeenCalled();
    expect(status).not.toHaveBeenCalled();
    expect(log.mock.calls[0][0]).toMatchObject({ stalled: false, longestGapMs: 40_000 });
  });
});

describe("stall registration", () => {
  let hermetic: Hermetic;
  beforeEach(() => { hermetic = hermeticDir({ settings: { stallWarningSeconds: 1 } }); });
  afterEach(() => hermetic.restore());
  const configure = (cwd: string, seconds: number) =>
    writeFileSync(join(cwd, ".pi", "subagents.json"), JSON.stringify({ stallWarningSeconds: seconds }));

  it("clears on shutdown and session replacement, and invalidates observers from the old session", () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const { pi, lifecycle } = makePi();
    const monitor = registerStallWatch(pi)!;
    const original = ctx({ hasUI: true, model: MODEL });
    const replacement = ctx({ hasUI: true, sessionManager: { getSessionId: () => "s2" } });
    const third = ctx({ hasUI: true, sessionManager: { getSessionId: () => "s3" } });
    const startSession = (context: typeof original) => lifecycle.get("session_start")({ type: "session_start" }, context);
    const startTurn = (context: typeof original) => {
      lifecycle.get("turn_start")(TURN, context);
      lifecycle.get("context")(CONTEXT, context);
    };
    startSession(original);
    startTurn(original);
    const worker = monitor.watch(WORKER);
    worker.observe(CONTEXT);
    advance(1_000);
    expect(original.ui.setStatus).toHaveBeenLastCalledWith(MODEL_STALL_EVENT, expect.stringContaining("main + 1 worker"));

    lifecycle.get("session_shutdown")({ type: "session_shutdown", reason: "reload" }, original);
    expect(original.ui.setStatus).toHaveBeenLastCalledWith(MODEL_STALL_EVENT, undefined);
    expect(vi.getTimerCount()).toBe(0);
    startSession(replacement);
    worker.observe(CONTEXT);
    startTurn(original); // Stale event cannot arm the new main observer.
    advance(1_000);
    expect(replacement.ui.setStatus).not.toHaveBeenCalled();
    startTurn(replacement);
    advance(1_000);
    expect(replacement.ui.setStatus).toHaveBeenLastCalledWith(MODEL_STALL_EVENT, "main: no output 1s · Esc to stop");

    startSession(third);
    expect(replacement.ui.setStatus).toHaveBeenLastCalledWith(MODEL_STALL_EVENT, undefined);
    startTurn(third);
    advance(1_000);
    expect(third.ui.setStatus).toHaveBeenLastCalledWith(MODEL_STALL_EVENT, "main: no output 1s · Esc to stop");
    lifecycle.get("agent_end")({ type: "agent_end" }, third);
    expect(third.ui.setStatus).toHaveBeenLastCalledWith(MODEL_STALL_EVENT, undefined);
    expect(vi.getTimerCount()).toBe(0);

    const emitted = pi.events.emit.mock.calls.map(([channel, event]: [string, ModelStallEvent]) => {
      expect(channel).toBe(MODEL_STALL_EVENT);
      return event;
    });
    const warnings = emitted.filter((event: ModelStallEvent) => event.state === "stalled");
    expect(warnings).toHaveLength(4);
    for (const warning of warnings) {
      expect(emitted.filter((event: ModelStallEvent) => event.stallId === warning.stallId)).toEqual([
        warning, { ...warning, state: "ended" },
      ]);
    }
  });

  it("ends on the main abort signal before a terminal event and removes finished listeners", () => {
    vi.useFakeTimers();
    const { pi, lifecycle } = makePi();
    registerStallWatch(pi);
    const controller = new AbortController();
    const add = vi.spyOn(controller.signal, "addEventListener");
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    const context = ctx({ hasUI: true, signal: controller.signal });
    lifecycle.get("session_start")({ type: "session_start" }, context);
    lifecycle.get("turn_start")(TURN, context);
    lifecycle.get("context")(CONTEXT, context);
    lifecycle.get("message_end")(END, context);
    expect(remove).toHaveBeenCalledWith("abort", add.mock.calls[0][1]);
    lifecycle.get("turn_start")(TURN, context);
    lifecycle.get("context")(CONTEXT, context);
    advance(1_000);
    const warning = pi.events.emit.mock.calls[0][1];
    controller.abort(); // A wedged provider need not emit a terminal event now.
    expect(pi.events.emit.mock.calls).toEqual([
      [MODEL_STALL_EVENT, warning], [MODEL_STALL_EVENT, { ...warning, state: "ended" }],
    ]);
    expect(context.ui.setStatus).toHaveBeenLastCalledWith(MODEL_STALL_EVENT, undefined);
    expect(remove).toHaveBeenCalledWith("abort", add.mock.calls[1][1]);
    expect(vi.getTimerCount()).toBe(0);
    lifecycle.get("message_end")(END, context);
    expect(pi.events.emit).toHaveBeenCalledTimes(2);
  });

  it("defers diagnostics, flushes on shutdown, and never appends them to a replacement context", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const { pi, lifecycle } = makePi();
    configure(hermetic.dir, 0);
    registerStallWatch(pi);
    let id = "s1";
    const context = ctx({ sessionManager: { getSessionId: () => id } });
    const startSession = () => lifecycle.get("session_start")({ type: "session_start" }, context);
    const finishSlowCall = () => {
      lifecycle.get("turn_start")(TURN, context);
      lifecycle.get("context")(CONTEXT, context);
      advance(30_000);
      lifecycle.get("message_end")(END, context);
    };
    startSession();
    finishSlowCall();
    expect(pi.appendEntry).not.toHaveBeenCalled();
    await nextTask();
    expect(pi.appendEntry).not.toHaveBeenCalled();
    lifecycle.get("turn_end")({ type: "turn_end" }, context);
    expect(pi.appendEntry).toHaveBeenCalledExactlyOnceWith(MODEL_CALL_ENTRY, expect.objectContaining({ longestGapMs: 30_000 }));

    finishSlowCall();
    id = "s2"; // Same manager object, now writing to a different session.
    await nextTask();
    expect(pi.appendEntry).toHaveBeenCalledOnce();
    startSession();
    finishSlowCall();
    lifecycle.get("session_shutdown")({ type: "session_shutdown", reason: "new" }, context);
    expect(pi.appendEntry).toHaveBeenCalledTimes(2);
    startSession();
    await nextTask();
    expect(pi.appendEntry).toHaveBeenCalledTimes(2);
    finishSlowCall();
    startSession(); // A replacement start may be the only reset event.
    expect(pi.appendEntry).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reads the config at session start, not during subsequent turns", () => {
    vi.useFakeTimers();
    const { pi, lifecycle } = makePi();
    registerStallWatch(pi);
    const context = ctx();
    const start = () => lifecycle.get("session_start")({}, context);
    const turn = () => {
      lifecycle.get("turn_start")(TURN, context);
      lifecycle.get("context")(CONTEXT, context);
      advance(1_000);
      lifecycle.get("turn_end")({ type: "turn_end" }, context);
    };
    start();
    configure(hermetic.dir, 0);
    turn();
    turn();
    expect(pi.events.emit.mock.calls.map(([, event]: [string, ModelStallEvent]) => event.state))
      .toEqual(["stalled", "ended", "stalled", "ended"]);
    start();
    turn();
    expect(pi.events.emit).toHaveBeenCalledTimes(4);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("starts watching only after real routed compaction and its async hooks", async () => {
    const faux = registerFauxProvider({ provider: "routed-stall", models: [{ id: "target", contextWindow: 1_000 }] });
    const target = faux.getModel();
    const virtual = { ...target, api: "pi-virtual", id: "router", contextWindow: 200_000 };
    const historic = { ...target, id: "historic", contextWindow: 200_000 };
    const backend = fauxModelBackend(virtual, [virtual, target, historic]);
    backend.modelRuntime.getPhysicalModel = backend.modelRuntime.getModel;
    backend.modelRuntime.resolveModel = async () => ({ model: target, thinkingLevel: "off" });
    const settingsManager = SettingsManager.inMemory({
      compaction: { enabled: true, keepRecentTokens: 100, reserveTokens: 300 }, retry: { enabled: false },
    });
    const sessionManager = SessionManager.inMemory(hermetic.dir);
    for (let i = 0; i < 3; i++) {
      sessionManager.appendMessage({ role: "user", content: "Old prompt ".repeat(350), timestamp: i });
      sessionManager.appendMessage({ ...fauxAssistantMessage("Previous answer"), api: historic.api, provider: historic.provider, model: historic.id });
    }
    const started = Promise.withResolvers<void>();
    const stream = createAssistantMessageEventStream();
    backend.modelRuntime.streamSimple = () => { started.resolve(); return stream; };
    const order: string[] = [];
    const events: ModelStallEvent[] = [];
    const loader = new DefaultResourceLoader({
      cwd: hermetic.dir, agentDir: getAgentDir(), settingsManager,
      extensionFactories: [pi => {
        registerStallWatch(pi);
        pi.events.on(MODEL_STALL_EVENT, event => { events.push(event as ModelStallEvent); });
        pi.on("turn_start", () => { order.push("turn"); });
        pi.on("session_before_compact", async ({ preparation }) => {
          order.push("before compaction");
          await vi.advanceTimersByTimeAsync(5_000);
          return { compaction: { summary: "Synthetic summary", firstKeptEntryId: preparation.firstKeptEntryId, tokensBefore: preparation.tokensBefore } };
        });
        pi.on("session_compact", async () => {
          order.push("after compaction");
          await vi.advanceTimersByTimeAsync(5_000);
        });
        pi.on("context", () => { order.push("context"); });
      }],
      noExtensions: true, noSkills: true, noThemes: true, noContextFiles: true, noPromptTemplates: true,
    });
    let session: AgentSession | undefined;
    let prompting: Promise<void> | undefined;
    try {
      await loader.reload();
      ({ session } = await createAgentSession({
        ...backend, model: virtual, settingsManager, sessionManager, cwd: hermetic.dir, resourceLoader: loader,
      }));
      await session.bindExtensions({});
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      prompting = session.prompt("New question");
      await Promise.race([started.promise, prompting.then(() => { throw new Error("Routed request did not reach the provider"); })]);
      expect(order).toEqual(["turn", "before compaction", "after compaction", "context"]);
      expect(events).toEqual([]);
      advance(999);
      expect(events).toEqual([]);
      advance(1);
      expect(events).toEqual([expect.objectContaining({ state: "stalled", scope: "main" })]);
    } finally {
      const message = { ...fauxAssistantMessage("Done"), api: target.api, provider: target.provider, model: target.id };
      stream.push({ type: "done", reason: "stop", message });
      stream.end(message);
      await prompting;
      await session?.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      session?.dispose();
      faux.unregister();
    }
  });

  it("ignores real Pi retry backoff, warns on a keepalive-only stream, and ends before the provider honors abort", async () => {
    configure(hermetic.dir, 30);
    const faux = registerFauxProvider({ provider: "stall-test", models: [{ id: "silent-model" }] });
    const model = faux.getModel();
    const backend = fauxModelBackend(model);
    const providerEntered = Promise.withResolvers<void>();
    const messageEndEntered = Promise.withResolvers<void>();
    const messageEndRelease = Promise.withResolvers<void>();
    const retryStarted = Promise.withResolvers<number>();
    let finishAbortedStream: (() => void) | undefined;
    let keepalive: (() => void | Promise<void>) | undefined;
    let attempts = 0;
    const response = (stopReason: StopReason, errorMessage?: string) => ({
      ...fauxAssistantMessage([], { stopReason, errorMessage }), api: model.api, provider: model.provider, model: model.id,
    });
    backend.modelRuntime.streamSimple = (_model: unknown, _context: unknown, options: SimpleStreamOptions) => {
      const stream = createAssistantMessageEventStream();
      if (++attempts === 1) {
        stream.push({ type: "error", reason: "error", error: response("error", "429 rate limit") });
        return stream;
      }
      stream.push({ type: "start", partial: response("pending") });
      keepalive = () => options.onProviderStreamEvent?.({ type: "ping" }, model);
      // Only the test can settle the stream: the provider ignores the signal at first.
      finishAbortedStream = () => stream.push({ type: "error", reason: "aborted", error: response("aborted") });
      providerEntered.resolve();
      return stream;
    };
    const events: ModelStallEvent[] = [];
    const receiveKeepalive = vi.fn();
    const settingsManager = SettingsManager.inMemory({
      compaction: { enabled: false }, retry: { enabled: true, maxRetries: 1, baseDelayMs: 60_000 },
    });
    const sessionManager = SessionManager.inMemory(hermetic.dir);
    const loader = new DefaultResourceLoader({
      cwd: hermetic.dir, agentDir: getAgentDir(), settingsManager,
      extensionFactories: [pi => {
        const monitor = registerStallWatch(pi)!;
        pi.on("message_end", async ({ message }) => {
          if (message.role !== "assistant" || message.stopReason !== "aborted") return;
          const worker = monitor.watch(WORKER);
          worker.observe(CONTEXT);
          advance(30_000);
          worker.observe(END);
          worker.dispose();
          messageEndEntered.resolve();
          await messageEndRelease.promise;
        });
        pi.events.on(MODEL_STALL_EVENT, event => { events.push(event as ModelStallEvent); });
        pi.on("provider_stream_event", event => { receiveKeepalive(event.data); });
      }],
      noExtensions: true, noSkills: true, noThemes: true, noContextFiles: true, noPromptTemplates: true,
    });
    let session: AgentSession | undefined;
    let prompt: Promise<void> | undefined;
    try {
      await loader.reload();
      ({ session } = await createAgentSession({
        ...backend, model, settingsManager, sessionManager, cwd: hermetic.dir, resourceLoader: loader,
      }));
      await session.bindExtensions({});
      session.subscribe(event => { if (event.type === "auto_retry_start") retryStarted.resolve(event.delayMs); });
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      prompt = session.prompt("private prompt for pinned Pi");
      const earlyEnd = prompt.then(() => { throw new Error("Session ended before the fake provider opened"); });
      const retryDelay = await Promise.race([retryStarted.promise, earlyEnd]);
      expect(retryDelay).toBeGreaterThan(30_000);
      await vi.advanceTimersByTimeAsync(retryDelay - 1);
      expect(session.isRetrying).toBe(true);
      expect(events).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      await Promise.race([providerEntered.promise, earlyEnd]);
      advance(29_999);
      await keepalive?.();
      expect(receiveKeepalive).toHaveBeenCalledExactlyOnceWith({ type: "ping" });
      expect(events).toEqual([]);
      advance(1);
      expect(events).toHaveLength(1);
      const [warning] = events;
      expect(warning).toMatchObject({ state: "stalled", phase: "first_output", scope: "main", provider: model.provider, model: model.id });
      const aborting = session.abort();
      expect(events).toEqual([warning, { ...warning, state: "ended" }]);
      expect(session.isIdle).toBe(false);
      finishAbortedStream?.();
      await messageEndEntered.promise;
      await nextTask(); // Other handlers can await across a task, not just a microtask.
      expect(sessionManager.getBranch().some(entry => entry.type === "custom" && entry.customType === MODEL_CALL_ENTRY)).toBe(false);
      messageEndRelease.resolve();
      await aborting;
      await prompt;
      await nextTask();
      const branch = sessionManager.getBranch();
      const index = branch.findIndex(entry => entry.type === "custom" && entry.customType === MODEL_CALL_ENTRY);
      expect(index).toBeGreaterThan(0);
      expect(branch[index - 1]).toMatchObject({ type: "message", message: { role: "assistant", stopReason: "aborted" } });
      expect(branch[index]).toMatchObject({ data: { scope: "main", longestGapMs: 30_000, stalled: true, stopReason: "aborted" } });
      expect(branch[index + 1]).toMatchObject({ customType: MODEL_CALL_ENTRY, data: { scope: "worker", longestGapMs: 30_000 } });
      expect(JSON.stringify([events, branch[index]])).not.toContain("private prompt for pinned Pi");
    } finally {
      try {
        messageEndRelease.resolve();
        const aborting = session?.abort();
        finishAbortedStream?.();
        await aborting;
        await prompt;
        await session?.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      } finally {
        session?.dispose();
        faux.unregister();
      }
    }
  });
});
