import type { CodexUsageWindow, readCodexUsage } from "./codex-usage.ts";

const MIN_REFRESH_MS = 60_000;
const IDLE_REFRESH_MS = 5 * MIN_REFRESH_MS;
const MAX_AGE_MS = IDLE_REFRESH_MS + MIN_REFRESH_MS;

/** Owns one timer and one read at most; the footer owns this controller. */
export function createCodexStatus(read: typeof readCodexUsage, repaint: () => void) {
  let enabled = false;
  let running = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let request: AbortController | undefined;
  let refreshRequested = false;
  let lastCheck = -Infinity;
  let snapshot: { at: number; windows: CodexUsageWindow[] } | undefined;

  function clearTimer() {
    clearTimeout(timer);
    timer = undefined;
  }
  function schedule(delay: number) {
    clearTimer();
    timer = setTimeout(() => { timer = undefined; void check(); }, delay);
    timer.unref();
  }
  function throttleDelay(now: number) {
    return Math.max(0, Math.min(MIN_REFRESH_MS, lastCheck + MIN_REFRESH_MS - now));
  }
  async function check() {
    if (!enabled || request) return;
    const controller = new AbortController();
    request = controller;
    refreshRequested = false;
    lastCheck = Date.now();
    let windows: CodexUsageWindow[];
    try { windows = await read(controller.signal); }
    catch { windows = []; }
    // A disconnected footer or a previous model selection cannot update the UI.
    if (request !== controller) return;
    request = undefined;
    const now = Date.now();
    const changed = snapshot !== undefined || windows.length > 0;
    snapshot = windows.length > 0 ? { at: now, windows } : undefined;
    const nextReset = Math.min(Infinity, ...windows.map(window => (window.resetsAt ?? 0) * 1000).filter(at => at > now));
    const delay = running || refreshRequested
      ? throttleDelay(now)
      : Math.max(MIN_REFRESH_MS, Math.min(IDLE_REFRESH_MS, nextReset - now));
    schedule(delay);
    if (changed) repaint();
  }

  return {
    setEnabled(next: boolean) {
      if (enabled === next) return;
      enabled = next;
      if (enabled) void check();
      else {
        clearTimer();
        request?.abort();
        request = undefined;
        snapshot = undefined;
      }
    },
    setRunning(next: boolean) {
      if (next && running) return;
      running = next;
      if (!enabled) return;
      if (request) { refreshRequested = true; return; }
      const delay = throttleDelay(Date.now());
      if (delay > 0) schedule(delay);
      else { clearTimer(); void check(); }
    },
    visibleWindows(): CodexUsageWindow[] {
      const now = Date.now();
      if (!snapshot || now - snapshot.at >= MAX_AGE_MS) return [];
      return snapshot.windows.filter(window => window.resetsAt === undefined || window.resetsAt * 1000 > now);
    },
  };
}

export function codexWindowLabel(minutes: number | undefined): string {
  if (minutes === undefined) return "window";
  if (minutes % 1440 === 0) return `${minutes / 1440}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}
