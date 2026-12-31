import { stallElapsed } from "../session/stall-timing.js";
import type { StallState } from "../session/stall-watch.js";
import type { AgentRecord } from "./types.js";
import type { Theme } from "./ui/agent-widget.js";

const listeners = new WeakMap<AgentRecord, Set<() => void>>();

export function setWorkerStall(record: AgentRecord, stall: StallState | undefined): void {
  record.stall = stall;
  for (const update of listeners.get(record) ?? []) update();
}

export function renderWorkerStall(theme: Pick<Theme, "fg">, prefix: string, stall: StallState, hint = " · /agents, x twice"): string {
  const { label } = stallElapsed(stall.silentSince);
  return theme.fg("dim", prefix) + theme.fg("warning", `no output ${label}`)
    + theme.fg("dim", hint + (stall.thinking ? " · may still be thinking" : ""));
}

/** For surfaces without an animation tick: repaint only when the text changes. */
export function watchWorkerStall(record: AgentRecord, requestRender: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let previous: string | undefined;
  const update = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    const stall = record.status === "running" ? record.stall : undefined;
    const elapsed = stall && stallElapsed(stall.silentSince);
    if (elapsed) {
      timer = setTimeout(update, elapsed.nextTickMs);
      timer.unref();
    }
    if (elapsed?.label !== previous) {
      previous = elapsed?.label;
      try { requestRender(); } catch { /* stale presentation must not interrupt a worker */ }
    }
  };
  const subscribers = listeners.get(record) ?? new Set<() => void>();
  listeners.set(record, subscribers);
  subscribers.add(update);
  update();
  return () => {
    if (!subscribers.delete(update)) return;
    if (subscribers.size === 0) listeners.delete(record);
    if (timer !== undefined) clearTimeout(timer);
  };
}
