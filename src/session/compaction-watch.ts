import { randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import type { ExtensionAPI, ExtensionContext, SessionBeforeCompactEvent } from "@earendil-works/pi-coding-agent";
import { inChildSessionContext } from "../workers/child-context.js";
import { loadStallWarningSeconds } from "../workers/settings.js";
import { bestEffort, elapsedLabel, scheduleUnref } from "./stall-timing.js";

export const COMPACTION_STALL_EVENT = "pi-dankhole:compaction-stall";
export const COMPACTION_WARNING_TEXT = "Compaction is taking longer than expected";

export interface CompactionStallEvent {
  version: 1;
  stallId: string;
  state: "stalled" | "ended";
  startedAt: number;
  thresholdMs: number;
}

type Reason = SessionBeforeCompactEvent["reason"];

const MANUAL_IDLE_RECHECK_MS = 250;
const MANUAL_IDLE_WINDOW_MS = 2_000;

type Attempt = {
  reason: Reason;
  startedAt: number;
  startedMono: number;
  cancelDeadline: () => void;
  removeAbortListener: () => void;
  warning?: CompactionStallEvent;
  ui?: ExtensionContext["ui"];
  cancelTick?: () => void;
  cancelIdleCheck?: () => void;
};

type Session = {
  ctx: ExtensionContext;
  manager: ExtensionContext["sessionManager"];
  id: string;
  thresholdMs: number;
  seen: WeakSet<AbortSignal>;
  attempt?: Attempt;
};

/** Parent compaction is timed independently of normal assistant streams. */
export function registerCompactionWatch(pi: ExtensionAPI): void {
  if (inChildSessionContext()) return;

  let active: Session | undefined;
  const pendingEvents: CompactionStallEvent[] = [];

  function publish(event: CompactionStallEvent) {
    pendingEvents.push(event);
    if (pendingEvents.length > 1) return;
    // Subscribers may synchronously abort or replace the session. Finish
    // delivering `stalled` before sending its reentrant `ended`.
    for (const next of pendingEvents) bestEffort(() => pi.events.emit(COMPACTION_STALL_EVENT, next));
    pendingEvents.length = 0;
  }

  function isCurrent(session: Session, ctx = session.ctx): boolean {
    // Read-only context accessors can throw after Pi tears down a runner.
    return active === session && bestEffort(() =>
      ctx.sessionManager === session.manager && session.manager.getSessionId() === session.id) === true;
  }

  function release(attempt: Attempt) {
    attempt.cancelDeadline();
    attempt.cancelTick?.();
    attempt.cancelIdleCheck?.();
    attempt.removeAbortListener();
    if (attempt.ui) bestEffort(() => attempt.ui?.setStatus(COMPACTION_STALL_EVENT, undefined));
    if (attempt.warning) publish({ ...attempt.warning, state: "ended" });
  }

  function stop(session: Session, attempt = session.attempt) {
    if (!attempt || session.attempt !== attempt) return;
    session.attempt = undefined;
    release(attempt);
  }

  function stillActive(session: Session, attempt: Attempt): boolean {
    if (session.attempt !== attempt) return false;
    if (isCurrent(session) && bestEffort(() => session.ctx.isIdle()) !== true) return true;
    stop(session, attempt);
    return false;
  }

  function paint(session: Session, attempt: Attempt) {
    if (!stillActive(session, attempt) || !attempt.ui) return;
    const { label, nextTickMs } = elapsedLabel(performance.now() - attempt.startedMono);
    attempt.cancelTick = scheduleUnref(() => paint(session, attempt), Math.ceil(nextTickMs));
    bestEffort(() => attempt.ui?.setStatus(COMPACTION_STALL_EVENT, `${COMPACTION_WARNING_TEXT} · ${label} · Esc to cancel`));
  }

  pi.on("session_start", (_event, ctx) => {
    const session = bestEffort(() => {
      const manager = ctx.sessionManager;
      return {
        ctx, manager, id: manager.getSessionId(), thresholdMs: loadStallWarningSeconds(ctx.cwd) * 1_000,
        seen: new WeakSet<AbortSignal>(),
      };
    });
    if (!session) return;
    const previous = active;
    active = session;
    if (previous) stop(previous);
  });
  pi.on("session_shutdown", (_event, ctx) => {
    const session = active;
    if (!session || (ctx !== session.ctx && !isCurrent(session, ctx))) return;
    active = undefined;
    stop(session);
  });

  pi.on("session_before_compact", ({ signal, reason }, ctx) => {
    const session = active;
    if (!session?.thresholdMs || !isCurrent(session, ctx) || session.seen.has(signal)) return;
    session.seen.add(signal);
    if (signal.aborted) return;

    const abortListener = addAbortListener(signal, () => stop(session, attempt));
    const attempt: Attempt = {
      reason, startedAt: Date.now(), startedMono: performance.now(),
      removeAbortListener: () => abortListener[Symbol.dispose](),
      cancelDeadline: scheduleUnref(() => {
        if (!stillActive(session, attempt) || attempt.warning) return;
        const warning: CompactionStallEvent = {
          version: 1, stallId: randomUUID(), state: "stalled", startedAt: attempt.startedAt, thresholdMs: session.thresholdMs,
        };
        attempt.warning = warning;
        publish({ ...warning });
        if (!stillActive(session, attempt)) return;
        attempt.ui = bestEffort(() => ctx.mode === "tui" && ctx.hasUI ? ctx.ui : undefined);
        paint(session, attempt);
      }, session.thresholdMs),
    };
    // Observe the latest distinct native start. Missing ID-less terminals
    // must never quarantine later compactions. Install before releasing the
    // old warning, since an `ended` subscriber can reenter the lifecycle.
    const previous = session.attempt;
    session.attempt = attempt;
    if (previous) release(previous);
  });

  function settle({ reason }: { reason: Reason }, ctx: ExtensionContext) {
    const session = active;
    const attempt = session?.attempt;
    if (!session || !attempt || attempt.reason !== reason || !isCurrent(session, ctx)) return;
    if (reason !== "manual") {
      // Pi serializes automatic compaction in the parent run loop and holds
      // its busy state through both automatic terminal hooks.
      stop(session, attempt);
      return;
    }
    // Manual failure releases Pi's busy state before dispatch. This ID-less
    // hook may be from an older operation (even one we never saw start).
    // Manual success can arrive before Pi is idle. For both, confirm public
    // idle instead of relying on the hook alone. Later hooks can delay idle;
    // give them a short bounded window without polling a busy session forever.
    if (!stillActive(session, attempt) || attempt.cancelIdleCheck) return;
    const until = performance.now() + MANUAL_IDLE_WINDOW_MS;
    const check = () => {
      attempt.cancelIdleCheck = undefined;
      if (!stillActive(session, attempt)) return;
      const remaining = until - performance.now();
      if (remaining > 0) attempt.cancelIdleCheck = scheduleUnref(check, Math.min(MANUAL_IDLE_RECHECK_MS, remaining));
    };
    attempt.cancelIdleCheck = scheduleUnref(check, 0);
  }
  pi.on("session_compact", settle);
  pi.on("session_compact_failed", settle);
  pi.on("agent_settled", (_event, ctx) => {
    const session = active;
    if (session?.attempt && isCurrent(session, ctx)) stillActive(session, session.attempt);
  });
}
