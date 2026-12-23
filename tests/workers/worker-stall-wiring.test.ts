import { type AgentSession, createAgentSession } from "@earendil-works/pi-coding-agent";
import { type Component, type TUI, visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StallSourceEvent } from "../../src/session/stall-watch.js";
import type { AgentManager } from "../../src/workers/agent-manager.js";
import workers from "../../src/workers/index.js";
import type { AgentRecord } from "../../src/workers/types.js";
import { AgentWidget, type Theme } from "../../src/workers/ui/agent-widget.js";
import { ConversationViewer } from "../../src/workers/ui/conversation-viewer.js";
import { FleetList } from "../../src/workers/ui/fleet-list.js";
import { setWorkerStall } from "../../src/workers/worker-stall.js";
import { ctx, type Hermetic, hermeticDir, makePi } from "./helpers/boot-extension.js";
import { fakeStallMonitor } from "./helpers/fake-stall-monitor.js";

vi.mock("@earendil-works/pi-coding-agent", async importOriginal => ({
  ...await importOriginal<typeof import("@earendil-works/pi-coding-agent")>(),
  createAgentSession: vi.fn(),
  getSettingsListTheme: () => ({
    cursor: "> ", label: String, value: String, description: String, hint: String,
  }),
}));

const managerKey = Symbol.for("pi-subagents:manager");
const registry = () => (globalThis as Record<symbol, unknown>)[managerKey] as Pick<AgentManager, "getRecord">;
const model = { provider: "faux", id: "worker-model", name: "Worker Model" };
const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };

function fakeSession() {
  const listeners = new Set<(event: StallSourceEvent) => void>();
  const stem = {
    model,
    agent: { transformContext: undefined },
    messages: [{ role: "user", content: "Work", timestamp: 0 }],
    bindExtensions: vi.fn(),
    setSessionName: vi.fn(),
    dispose: vi.fn(),
    abort: vi.fn(),
    steer: vi.fn(async () => {}),
    prompt: vi.fn<() => Promise<void>>(),
    subscribe: (listener: (event: StallSourceEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  let finish: () => void;
  let fail: (error: Error) => void;
  stem.prompt.mockImplementation(() => new Promise<void>((resolve, reject) => {
    finish = resolve;
    fail = reject;
  }));
  const session = stem as unknown as AgentSession;
  vi.mocked(createAgentSession).mockResolvedValueOnce({ session } as Awaited<ReturnType<typeof createAgentSession>>);
  return {
    session,
    listeners,
    prompt: stem.prompt,
    abort: stem.abort,
    emit: (event: StallSourceEvent) => { for (const listener of listeners) listener(event); },
    finish: () => finish?.(),
    fail: (error: Error) => fail?.(error),
  };
}

function workerRecord(watch: ReturnType<typeof fakeStallMonitor>["watches"][number]): AgentRecord {
  if (watch.target.scope !== "worker") throw new Error("Expected worker scope");
  return registry().getRecord(watch.target.agentId)!;
}

describe("worker monitor wiring", () => {
  let hermetic: Hermetic;
  let app: ReturnType<typeof makePi>;
  let watches: ReturnType<typeof fakeStallMonitor>["watches"];
  let monitor: ReturnType<typeof fakeStallMonitor>["monitor"];
  const sessions: ReturnType<typeof fakeSession>[] = [];
  const context = (overrides?: Record<string, unknown>) => ctx({ isProjectTrusted: () => false, ...overrides });
  const spawn = (description: string, background: boolean, options: Record<string, unknown> = {}, update = vi.fn()) =>
    app.tools.get("Agent").execute(description, {
      prompt: "Work", description, isolated: true, run_in_background: background, ...options,
    }, undefined, update, context());
  const resume = (record: AgentRecord, background: boolean, update = vi.fn()) =>
    app.tools.get("Agent").execute("resume", {
      prompt: "Continue", resume: record.id, run_in_background: background,
    }, undefined, update, context());
  const startSession = () => {
    const child = fakeSession();
    sessions.push(child);
    return child;
  };

  beforeEach(async () => {
    vi.mocked(createAgentSession).mockReset();
    hermetic = hermeticDir({ settings: { outputTranscript: false, rememberAgents: false, maxConcurrent: 1, stallWarningSeconds: 45, graceTurns: 1 } });
    ({ monitor, watches } = fakeStallMonitor());
    app = makePi();
    workers(app.pi, monitor);
    await app.lifecycle.get("session_start")({}, context());
  });

  afterEach(async () => {
    for (const session of sessions.splice(0)) session.finish();
    await app.lifecycle.get("session_shutdown")();
    hermetic.restore();
  });

  it("observes every worker session event and removes the warning after recovery or a rejected prompt", async () => {
    const child = startSession();
    const update = vi.fn();
    const execution = spawn("Foreground worker", false, {}, update);
    await vi.waitFor(() => expect(child.prompt).toHaveBeenCalledOnce());
    const [watch] = watches;
    const record = workerRecord(watch);
    expect(watch.target).toEqual({ scope: "worker", agentId: record.id, description: "Foreground worker" });
    expect(watch.model?.()).toMatchObject(model);
    const events = [
      { type: "turn_start" },
      { type: "message_end", message: { role: "user" } },
      { type: "auto_retry_start" },
      { type: "compaction_start" },
      { type: "compaction_end", aborted: true },
      { type: "tool_execution_start", toolName: "read" },
    ];
    for (const event of events) child.emit(event);
    expect(watch.observe.mock.calls.map(([event]) => event)).toEqual(events);

    watch.change({ silentSince: Date.now() - 180_000, phase: "streaming" });
    await vi.waitFor(() => expect(update.mock.lastCall?.[0].details.stall).toBeDefined());
    const card = app.tools.get("Agent").renderResult(update.mock.lastCall![0], { isPartial: true }, theme, { isError: false });
    expect(card.render(80).join("\n")).toContain("no output 3m · /agents, x twice");
    watch.change(undefined);
    await vi.waitFor(() => expect(update.mock.lastCall?.[0].details).toMatchObject({ activity: "reading…", stall: undefined }));

    watch.change({ silentSince: Date.now() - 120_000, phase: "first_output" });
    child.fail(new Error("synthetic worker failure"));
    await execution;
    expect(record.status).toBe("error");
    expect(record.stall).toBeUndefined();
    expect(watch.dispose).toHaveBeenCalledOnce();
    expect(child.listeners.size).toBe(0);
  });

  it("does not create a watch when session creation fails", async () => {
    vi.mocked(createAgentSession).mockRejectedValueOnce(new Error("synthetic startup failure"));
    await spawn("Startup failure", false);
    expect(watches).toHaveLength(0);
  });

  it("watches a queued background resume only when it starts and unwatches it immediately on stop", async () => {
    const reused = startSession();
    await spawn("Background worker", true);
    await vi.waitFor(() => expect(reused.prompt).toHaveBeenCalledOnce());
    const initial = watches[0];
    const record = workerRecord(initial);
    reused.finish();
    await record.promise;
    expect(initial.dispose).toHaveBeenCalledOnce();
    expect(reused.listeners.size).toBe(0);

    const blocker = startSession();
    await spawn("Occupy the background slot", true);
    await vi.waitFor(() => expect(blocker.prompt).toHaveBeenCalledOnce());
    await resume(record, true);
    expect(record.status).toBe("queued");
    expect(watches).toHaveLength(2);
    blocker.finish();
    await vi.waitFor(() => expect(reused.prompt).toHaveBeenCalledTimes(2));
    const resumed = watches[2];
    expect(resumed.target).toEqual(initial.target);
    const event = { type: "turn_start" };
    reused.emit(event);
    expect(resumed.observe).toHaveBeenCalledExactlyOnceWith(event);
    expect(initial.observe).not.toHaveBeenCalled();
    resumed.change({ silentSince: Date.now() - 120_000, phase: "first_output" });
    await app.tools.get("stop_subagent").execute("stop", { agent_id: record.id }, undefined, undefined, context());
    expect(resumed.dispose).toHaveBeenCalledOnce();
    expect(record.stall).toBeUndefined();
    reused.emit({ type: "agent_end" });
    expect(resumed.observe).toHaveBeenCalledOnce();
    reused.finish();
    await record.promise;
    expect(resumed.dispose).toHaveBeenCalledOnce();
    expect(reused.listeners.size).toBe(0);
  });

  it("updates and clears a foreground resume even though it has no spinner", async () => {
    const child = startSession();
    const initial = spawn("Blocking worker", false);
    await vi.waitFor(() => expect(child.prompt).toHaveBeenCalledOnce());
    const record = workerRecord(watches[0]);
    child.finish();
    await initial;
    const update = vi.fn();
    const executing = resume(record, false, update);
    await vi.waitFor(() => expect(child.prompt).toHaveBeenCalledTimes(2));
    const resumed = watches[1];
    resumed.change({ silentSince: Date.now() - 180_000, phase: "first_output" });
    const details = update.mock.lastCall?.[0].details;
    expect(details).toMatchObject({ agentId: record.id, status: "running", stall: { phase: "first_output" } });
    const card = app.tools.get("Agent").renderResult(update.mock.lastCall![0], { isPartial: true }, theme, { isError: false });
    expect(card.render(80).join("\n")).toContain("no output 3m · /agents, x twice");
    resumed.change(undefined);
    expect(update.mock.lastCall?.[0].details).toMatchObject({ activity: "thinking…", stall: undefined });
    child.finish();
    await executing;
    expect(resumed.dispose).toHaveBeenCalledOnce();
    expect(child.listeners.size).toBe(0);
  });

  it("disposes on the max-turn abort even without a final session event", async () => {
    const child = startSession();
    const execution = spawn("Hit turn limit", false, { max_turns: 1 });
    await vi.waitFor(() => expect(child.prompt).toHaveBeenCalledOnce());
    const [watch] = watches;
    const record = workerRecord(watch);
    watch.change({ silentSince: Date.now() - 120_000, phase: "first_output" });
    child.emit({ type: "turn_end" });
    child.emit({ type: "turn_end" });
    expect(child.abort).toHaveBeenCalledOnce();
    expect(record.stall).toBeUndefined();
    expect(watch.dispose).toHaveBeenCalledOnce();
    child.finish();
    await execution;
    expect(record.status).toBe("aborted");
    expect(watch.dispose).toHaveBeenCalledOnce();
    expect(child.listeners.size).toBe(0);
  });

  it("does not offer the config-only threshold in /agents Settings", async () => {
    const select = vi.fn().mockResolvedValueOnce("Settings");
    const rendered: string[] = [];
    const custom = vi.fn(async factory => {
      const component = factory({ requestRender() {} }, theme, {}, () => {});
      for (let i = 0; i < 30; i++) {
        rendered.push(...component.render(100));
        component.handleInput("\x1b[B");
      }
    });
    await app.commands.get("agents").handler("", context({ ui: { select, custom, notify: vi.fn() } }));
    expect(rendered.join("\n")).toContain("Grace turns");
    expect(rendered.join("\n")).not.toMatch(/stall|without model output/i);
  });
});

describe("live worker stall surfaces", () => {
  it("renders widget, fleet and viewer at narrow and wide widths, then updates and clears", () => {
    vi.useFakeTimers();
    const child = fakeSession();
    const record: AgentRecord = {
      id: "w", description: "Verify the worker UI", status: "running", startedAt: Date.now() - 210_000,
      session: child.session, toolUses: 0, compactionCount: 0,
      lifetimeUsage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };
    // This middle worker is outside both default visible windows: the widget
    // is newest first, while the fleet is oldest first.
    const records = Array.from({ length: 13 }, (_, i) => i === 6 ? record : {
      ...record, id: `other-${i}`, description: `Other ${i}`, startedAt: record.startedAt + 6 - i,
    });
    const manager = { listAgents: () => records } as AgentManager;
    const activity = { activeTools: new Map<string, string>(), toolUses: 0, responseText: "", turnCount: 1 };
    const activities = new Map([[record.id, activity]]);
    const requestRender = vi.fn();
    const terminal = { rows: 32, columns: 80 };
    const viewerTui = { mode: "regular", terminal, requestRender } as unknown as TUI;
    const widgetRenders = new Map<string, ReturnType<typeof vi.fn>>();
    const widgets = new Map<string, Component>();
    const ui = {
      setWidget: (key: string, make?: (tui: TUI, theme: Theme) => Component) => {
        if (make) {
          const render = vi.fn();
          widgetRenders.set(key, render);
          widgets.set(key, make({ ...viewerTui, requestRender: render } as TUI, theme));
        } else widgets.delete(key);
      },
      setStatus: vi.fn(), onTerminalInput: () => () => {}, getEditorText: () => "", notify: vi.fn(),
      custom: async <T>() => undefined as T,
    };
    const widget = new AgentWidget(manager, activities);
    const fleet = new FleetList(manager, activities);
    const viewer = new ConversationViewer(viewerTui, child.session, record, activity, theme, () => {});
    try {
      widget.setUICtx(ui);
      widget.update();
      fleet.setUICtx(ui);
      fleet.update();
      expect(widgets.size).toBe(2);
      const surfaces = [...widgets.values(), viewer];
      for (const surface of widgets.values()) expect(surface.render(90).join("\n")).not.toContain(record.description);
      const baselineTimers = vi.getTimerCount();
      const assertWidgetRepaints = () => {
        expect(widgetRenders.size).toBe(2);
        for (const render of widgetRenders.values()) {
          expect(render).toHaveBeenCalled();
          render.mockClear();
        }
      };
      for (const render of widgetRenders.values()) render.mockClear();
      requestRender.mockClear();
      setWorkerStall(record, { silentSince: Date.now() - 180_000, phase: "first_output", thinking: true });
      expect(requestRender).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(baselineTimers + 1); // viewer only
      vi.advanceTimersByTime(200); // Background surfaces have existing animation intervals.
      assertWidgetRepaints();
      for (const surface of surfaces) {
        for (const width of [80, 36]) {
          terminal.columns = width;
          const lines = surface.render(width);
          const text = lines.join("\n");
          expect(text).toContain("no output 3m");
          if (width === 80) {
            expect(text).toContain(surface === viewer ? " · x twice" : " · /agents, x twice");
            expect(text).toContain("may still be thinking");
          }
          expect(lines.every(line => visibleWidth(line) <= width)).toBe(true);
        }
      }
      terminal.columns = 80;
      vi.advanceTimersByTime(59_800);
      expect(requestRender).toHaveBeenCalledTimes(2);
      assertWidgetRepaints();
      for (const surface of surfaces) expect(surface.render(80).join("\n")).toContain("no output 4m");
      setWorkerStall(record, undefined);
      expect(requestRender).toHaveBeenCalledTimes(3);
      expect(vi.getTimerCount()).toBe(baselineTimers);
      vi.advanceTimersByTime(200);
      assertWidgetRepaints();
      for (const surface of surfaces) expect(surface.render(80).join("\n")).not.toContain("no output");
    } finally {
      viewer.dispose();
      widget.dispose();
      fleet.dispose();
      vi.useRealTimers();
    }
  });
});
