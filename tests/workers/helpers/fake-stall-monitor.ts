import { vi } from "vitest";
import type { StallMonitor, StallSourceEvent, StallState, StallTarget, WatchOptions } from "../../../src/session/stall-watch.js";

export function fakeStallMonitor() {
  const watches: ReturnType<typeof makeWatch>[] = [];
  const monitor = {
    watch: vi.fn((target: StallTarget, options?: WatchOptions) => {
      const watch = makeWatch(target, options);
      watches.push(watch);
      return watch;
    }),
  } satisfies StallMonitor;
  return { monitor, watches };
}

function makeWatch(target: StallTarget, options?: WatchOptions) {
  const change = (state: StallState | undefined) => options?.onChange?.(state);
  return {
    target,
    model: options?.model,
    observe: vi.fn<(event: StallSourceEvent) => void>(),
    change,
    dispose: vi.fn(() => change(undefined)),
  };
}
