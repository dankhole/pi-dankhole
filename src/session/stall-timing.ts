/** Warning delivery must not interfere with Pi's own lifecycle. */
export function bestEffort<T>(callback: () => T): T | undefined {
  try { return callback(); } catch { return undefined; }
}

export function scheduleUnref(callback: () => void, delayMs: number): () => void {
  const timeout = setTimeout(callback, delayMs);
  timeout.unref();
  return () => clearTimeout(timeout);
}

export function stallElapsed(since: number) {
  return elapsedLabel(Date.now() - since);
}

export function elapsedLabel(elapsedMs: number) {
  const elapsed = Math.max(0, elapsedMs);
  const unit = elapsed < 60_000 ? 1_000 : 60_000;
  return { label: `${Math.floor(elapsed / unit)}${unit === 1_000 ? "s" : "m"}`, nextTickMs: unit - elapsed % unit };
}
