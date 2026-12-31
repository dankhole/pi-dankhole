import { getEventListeners } from "node:events";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir, type SessionBeforeCompactEvent } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COMPACTION_STALL_EVENT, type CompactionStallEvent, registerCompactionWatch } from "../../src/session/compaction-watch.js";
import { MODEL_STALL_EVENT, registerStallWatch } from "../../src/session/stall-watch.js";
import { ctx, type Hermetic, hermeticDir, makePi } from "./helpers/boot-extension.js";

type Reason = SessionBeforeCompactEvent["reason"];
const epoch = 1_700_000_000_000;
const label = (elapsed: string) => `Compaction is taking longer than expected · ${elapsed} · Esc to cancel`;
const advance = (ms: number) => vi.advanceTimersByTime(ms);

let hermetic: Hermetic;
beforeEach(() => {
  hermetic = hermeticDir();
  vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(epoch);
});
afterEach(() => {
  vi.useRealTimers();
  hermetic.restore();
});

const configure = (seconds: number, project = true) => writeFileSync(
  join(project ? join(hermetic.dir, ".pi") : getAgentDir(), "subagents.json"),
  JSON.stringify({ stallWarningSeconds: seconds }),
);

function harness(context = ctx({ mode: "tui", hasUI: true })) {
  const { pi, lifecycle } = makePi();
  registerCompactionWatch(pi);
  const idleByContext = new WeakMap<object, boolean>();
  const setIdle = (idle: boolean, destination = context) => {
    idleByContext.set(destination, idle);
    destination.isIdle = () => idleByContext.get(destination) === true;
  };
  const send = (type: string, details: Record<string, unknown>, destination = context) =>
    lifecycle.get(type)({ type, ...details }, destination);
  const before = (reason: Reason = "threshold", control = new AbortController(), destination = context) => {
    setIdle(false, destination);
    send("session_before_compact", { reason, signal: control.signal, customInstructions: "private input" }, destination);
    return control;
  };
  send("session_start", {});
  return {
    pi, context, before, send, setIdle,
    start: (destination = context) => send("session_start", {}, destination),
    finish: (reason: Reason = "threshold", type = "session_compact", destination = context) => {
      setIdle(true, destination);
      send(type, { reason, errorMessage: "private error" }, destination);
    },
    payloads: (): CompactionStallEvent[] => pi.events.emit.mock.calls.map(([channel, event]: [string, CompactionStallEvent]) => {
      expect(channel).toBe(COMPACTION_STALL_EVENT);
      return event;
    }),
  };
}

describe("compaction deadline", () => {
  it("warns once at the default threshold, ticks elapsed time, and ends with identical wire metadata", () => {
    const h = harness();
    const control = h.before();
    advance(119_999);
    expect(h.context.ui.setStatus).not.toHaveBeenCalled();
    expect(h.payloads()).toEqual([]);
    advance(1);
    const stalled = { version: 1, stallId: expect.any(String), state: "stalled", startedAt: epoch, thresholdMs: 120_000 };
    expect(h.payloads()).toEqual([stalled]);
    expect(h.context.ui.setStatus).toHaveBeenLastCalledWith(COMPACTION_STALL_EVENT, label("2m"));
    advance(60_000);
    expect(h.context.ui.setStatus).toHaveBeenLastCalledWith(COMPACTION_STALL_EVENT, label("3m"));
    expect(h.payloads()).toEqual([stalled]);
    const actual = h.payloads()[0];
    h.finish();
    expect(h.payloads()).toEqual([actual, { ...actual, state: "ended" }]);
    expect(h.context.ui.setStatus).toHaveBeenLastCalledWith(COMPACTION_STALL_EVENT, undefined);
    expect(getEventListeners(control.signal, "abort")).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("uses monotonic time for the deadline and elapsed ticks across wall clock jumps", () => {
    configure(1);
    const h = harness();
    h.before();
    advance(500);
    vi.setSystemTime(epoch - 120_000);
    advance(499);
    expect(h.payloads()).toEqual([]);
    advance(1);
    expect(h.context.ui.setStatus).toHaveBeenLastCalledWith(COMPACTION_STALL_EVENT, label("1s"));
    const [stalled] = h.payloads();
    expect(stalled).toMatchObject({ startedAt: epoch, thresholdMs: 1_000 });
    vi.setSystemTime(epoch + 86_400_000);
    advance(999);
    expect(h.context.ui.setStatus).toHaveBeenCalledOnce();
    advance(1);
    expect(h.context.ui.setStatus).toHaveBeenLastCalledWith(COMPACTION_STALL_EVENT, label("2s"));
    h.finish();
    expect(h.payloads()).toEqual([stalled, { ...stalled, state: "ended" }]);
  });

  it("uses the effective session-start setting (project overrides global, including zero)", () => {
    configure(2, false);
    configure(1);
    const h = harness();
    configure(0);
    h.before("manual");
    advance(999);
    expect(h.payloads()).toEqual([]);
    advance(1);
    expect(h.payloads()[0]).toMatchObject({ thresholdMs: 1_000 });
    h.finish("manual");
    h.start();
    const control = h.before("overflow");
    expect(vi.getTimerCount()).toBe(0);
    expect(getEventListeners(control.signal, "abort")).toEqual([]);
    advance(120_000);
    expect(h.payloads()).toHaveLength(2);
  });

  it.each(["session_compact", "session_compact_failed"])("cleans up on %s without an ending if the threshold was never reached", event => {
    const h = harness();
    const control = h.before("manual");
    advance(119_999);
    h.finish("manual", event);
    expect(getEventListeners(control.signal, "abort")).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    advance(120_000);
    expect(h.payloads()).toEqual([]);
    expect(h.context.ui.setStatus).not.toHaveBeenCalled();
  });

  it("closes a warned overflow compaction on failure even when bus and UI throw", () => {
    configure(1);
    const h = harness();
    h.pi.events.emit.mockImplementation(() => { throw new Error("bus unavailable"); });
    h.context.ui.setStatus.mockImplementation(() => { throw new Error("UI unavailable"); });
    const control = h.before("overflow");
    expect(() => advance(1_000)).not.toThrow();
    expect(h.context.ui.setStatus).toHaveBeenLastCalledWith(COMPACTION_STALL_EVENT, label("1s"));
    expect(() => h.finish("overflow", "session_compact_failed")).not.toThrow();
    const [stalled, ended] = h.payloads();
    expect(ended).toEqual({ ...stalled, state: "ended" });
    expect(h.context.ui.setStatus).toHaveBeenLastCalledWith(COMPACTION_STALL_EVENT, undefined);
    expect(getEventListeners(control.signal, "abort")).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reports headless stalls through the bus without any TUI writes", () => {
    configure(1, false);
    const h = harness(ctx());
    const control = h.before();
    advance(1_000);
    expect(h.payloads()).toEqual([expect.objectContaining({ thresholdMs: 1_000, state: "stalled" })]);
    expect(vi.getTimerCount()).toBe(0);
    control.abort();
    expect(h.payloads().map(event => event.state)).toEqual(["stalled", "ended"]);
    expect(h.context.ui.setStatus).not.toHaveBeenCalled();
  });

  it("clears a displayed warning when signalled without waiting for an abort-ignoring operation", () => {
    configure(1);
    const h = harness();
    const control = h.before();
    advance(1_000);
    expect(h.context.ui.setStatus).toHaveBeenLastCalledWith(COMPACTION_STALL_EVENT, label("1s"));
    control.abort();
    expect(h.context.ui.setStatus).toHaveBeenLastCalledWith(COMPACTION_STALL_EVENT, undefined);
    expect(h.payloads().map(event => event.state)).toEqual(["stalled", "ended"]);
    advance(120_000); // The backend has not responded and no terminal hook was delivered.
    expect(vi.getTimerCount()).toBe(0);
    expect(h.context.ui.setStatus).toHaveBeenCalledTimes(2);
    h.finish("threshold", "session_compact_failed");
    expect(h.payloads()).toHaveLength(2);
  });

  it("queues a synchronous bus abort behind the current delivery, without flashing a warning or leaking a tick", () => {
    configure(1);
    const h = harness();
    const control = new AbortController();
    control.signal.addEventListener("abort", event => event.stopImmediatePropagation(), { once: true });
    h.before("threshold", control);
    const laterSubscriber: string[] = [];
    h.pi.events.emit.mockImplementation((_channel: string, event: CompactionStallEvent) => {
      if (event.state === "stalled") control.abort();
      laterSubscriber.push(event.state);
    });
    advance(1_000);
    expect(laterSubscriber).toEqual(["stalled", "ended"]);
    expect(h.context.ui.setStatus).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("never arms on an already aborted signal or warns after an early abort", () => {
    configure(1);
    const h = harness();
    const aborted = new AbortController();
    aborted.abort();
    h.before("threshold", aborted);
    expect(vi.getTimerCount()).toBe(0);
    h.finish("threshold", "session_compact_failed");
    const early = h.before();
    advance(999);
    early.abort();
    expect(vi.getTimerCount()).toBe(0);
    advance(1_000);
    expect(h.payloads()).toEqual([]);
    expect(h.context.ui.setStatus).not.toHaveBeenCalled();
  });

  it("does not restart on a duplicate hook or settle on an unrelated native terminal hook", () => {
    configure(1);
    const h = harness();
    const control = h.before("overflow");
    advance(500);
    h.before("overflow", control);
    h.send("session_compact_failed", { reason: "manual" });
    advance(500);
    expect(h.payloads()[0]).toMatchObject({ startedAt: epoch, state: "stalled" });
    h.finish("overflow");
    expect(h.payloads().map(event => event.state)).toEqual(["stalled", "ended"]);
  });

  it("does not clear a busy newer manual attempt on a delayed failure for an unobserved start", () => {
    configure(1);
    const h = harness(ctx());
    // Old manual compaction failed before our hook; Pi released busy before
    // dispatching that failure. A new manual request reaches our hook first.
    h.before("manual");
    advance(1_000);
    const [current] = h.payloads();
    h.send("session_compact_failed", { reason: "manual" });
    advance(10_000);
    expect(h.payloads()).toEqual([current]);
    expect(current.state).toBe("stalled");
    expect(vi.getTimerCount()).toBe(0); // Bounded checks, no headless poll.
    h.finish("manual", "session_compact_failed");
    expect(h.payloads()).toEqual([current, { ...current, state: "ended" }]);
  });

  it("waits for confirmed native idle after manual success dispatch in a busy runtime", () => {
    configure(1);
    const h = harness(ctx());
    const control = h.before("manual");
    advance(1_000);
    h.send("session_compact", { reason: "manual" });
    advance(1);
    expect(h.payloads().map(event => event.state)).toEqual(["stalled"]);
    h.setIdle(true);
    advance(250);
    expect(h.payloads().map(event => event.state)).toEqual(["stalled", "ended"]);
    expect(getEventListeners(control.signal, "abort")).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([false, true])("tracks newer attempts despite overlap and a missing terminal (old attempt aborted: %s)", aborted => {
    configure(1);
    const h = harness();
    const first = h.before("manual");
    advance(1_000);
    if (aborted) first.abort();
    const second = h.before("manual");
    expect(getEventListeners(first.signal, "abort")).toEqual([]);
    expect(h.payloads().map(event => event.state)).toEqual(["stalled", "ended"]);
    advance(1_000);
    const [oldStall, , nextStall] = h.payloads();
    expect(nextStall).toMatchObject({ state: "stalled", startedAt: epoch + 1_000, thresholdMs: 1_000 });
    expect(nextStall.stallId).not.toBe(oldStall.stallId);
    first.abort();
    h.setIdle(true);
    h.send("agent_settled", {}); // A genuine idle boundary, with neither terminal hook delivered.
    expect(getEventListeners(second.signal, "abort")).toEqual([]);
    expect(h.payloads()[3]).toEqual({ ...nextStall, state: "ended" });
    h.before("manual");
    advance(1_000);
    expect(h.payloads()[4]).toMatchObject({ state: "stalled", startedAt: epoch + 2_000 });
    h.finish("manual");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("tears down across session replacement and shutdown without accepting old lifecycle events", () => {
    configure(1);
    const h = harness();
    const first = h.before();
    advance(1_000);
    const replacement = ctx({ mode: "tui", hasUI: true, sessionManager: { getSessionId: () => "s2" } });
    h.start(replacement);
    expect(getEventListeners(first.signal, "abort")).toEqual([]);
    expect(h.context.ui.setStatus).toHaveBeenLastCalledWith(COMPACTION_STALL_EVENT, undefined);
    first.abort();
    h.before("threshold", undefined, h.context);
    const current = h.before("threshold", undefined, replacement);
    h.finish("threshold", "session_compact_failed", h.context);
    h.send("session_shutdown", {}, h.context);
    advance(1_000);
    expect(replacement.ui.setStatus).toHaveBeenLastCalledWith(COMPACTION_STALL_EVENT, label("1s"));
    h.send("session_shutdown", {}, replacement);
    expect(replacement.ui.setStatus).toHaveBeenLastCalledWith(COMPACTION_STALL_EVENT, undefined);
    expect(getEventListeners(current.signal, "abort")).toEqual([]);
    advance(120_000);
    expect(vi.getTimerCount()).toBe(0);
    expect(h.payloads().map(event => event.state)).toEqual(["stalled", "ended", "stalled", "ended"]);
  });

  it("does not paint the old warning if a bus subscriber replaces the session synchronously", () => {
    configure(1);
    const h = harness();
    const replacement = ctx({ mode: "tui", hasUI: true, sessionManager: { getSessionId: () => "s2" } });
    h.pi.events.emit.mockImplementationOnce(() => {
      h.start(replacement);
      h.before("threshold", undefined, replacement);
    });
    h.before();
    advance(1_000);
    expect(h.payloads().map(event => event.state)).toEqual(["stalled", "ended"]);
    expect(h.context.ui.setStatus).not.toHaveBeenCalled();
    advance(1_000);
    expect(replacement.ui.setStatus).toHaveBeenLastCalledWith(COMPACTION_STALL_EVENT, label("1s"));
    h.finish("threshold", "session_compact", replacement);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("drops a stale deadline when the live manager changes sessions in place", () => {
    configure(1);
    let id = "s1";
    const h = harness(ctx({ mode: "tui", hasUI: true, sessionManager: { getSessionId: () => id } }));
    const control = h.before();
    id = "s2";
    advance(1_000);
    expect(getEventListeners(control.signal, "abort")).toEqual([]);
    expect(h.payloads()).toEqual([]);
    expect(h.context.ui.setStatus).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not clear simultaneous main/worker warnings when compaction ends", () => {
    configure(1);
    const h = harness();
    const { pi, lifecycle } = makePi();
    const monitor = registerStallWatch(pi)!;
    lifecycle.get("session_start")({}, h.context);
    lifecycle.get("context")({ type: "context" }, h.context);
    const worker = monitor.watch({ scope: "worker", agentId: "worker-1", description: "Review" });
    worker.observe({ type: "context" });
    h.before();
    advance(1_000);
    expect(h.context.ui.setStatus).toHaveBeenCalledWith(MODEL_STALL_EVENT, expect.stringContaining("main + 1 worker"));
    expect(h.context.ui.setStatus).toHaveBeenCalledWith(COMPACTION_STALL_EVENT, label("1s"));
    h.finish();
    expect(h.context.ui.setStatus).toHaveBeenLastCalledWith(COMPACTION_STALL_EVENT, undefined);
    expect(h.context.ui.setStatus).not.toHaveBeenCalledWith(MODEL_STALL_EVENT, undefined);
    lifecycle.get("session_shutdown")({}, h.context);
    expect(vi.getTimerCount()).toBe(0);
  });
});
