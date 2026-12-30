import { createRequire, findPackageJSON } from "node:module";
import { registerSessionResourceCleanup } from "@earendil-works/pi-ai";
import type { getOpenAICodexWebSocketDebugStats } from "@earendil-works/pi-ai/api/openai-codex-responses";

type ReadStats = typeof getOpenAICodexWebSocketDebugStats;

// Pi 1.12's unbundled loader aliases pi-ai/* under a single extension-view
// file. Resolve the host's public ./api/* export at opt-in instead. Never probe
// private paths or bundled chunks: a separate module's map won't show deltas.
export function loadWebSocketStats(hostCleanup = registerSessionResourceCleanup): ReadStats | undefined {
  try {
    const host = import.meta.resolve("@earendil-works/pi-coding-agent");
    const manifest = findPackageJSON("@earendil-works/pi-ai", host);
    if (!manifest) return;
    const require = createRequire(manifest);
    const exports = require(manifest).exports;
    // A bundled CLI can resolve our dev dependency instead of its embedded SDK.
    // Compare the session registry shared by the root and the Codex provider
    // before loading the provider module or accepting any of its counters.
    const registry: unknown = exports?.["./session-resources"]?.import;
    if (typeof registry !== "string" || !registry.startsWith("./") || typeof hostCleanup !== "function" ||
        require(registry).registerSessionResourceCleanup !== hostCleanup) return;
    const target: unknown = exports?.["./api/*"]?.import;
    if (typeof target !== "string" || !target.startsWith("./") || !target.includes("*")) return;
    const api: { getOpenAICodexWebSocketDebugStats?: ReadStats } = require(target.replace("*", "openai-codex-responses"));
    if (typeof api.getOpenAICodexWebSocketDebugStats === "function") return api.getOpenAICodexWebSocketDebugStats;
  } catch {
    // Unavailable instrumentation must not prevent tracing or loading the extension.
  }
}

// Keep only cumulative counters, never the previous response ID or last error.
export function snapshot(read: ReadStats | undefined, session: string) {
  try {
    const stats = read?.(session);
    if (!stats || stats.websocketFallbackActive) return;
    const { requests, connectionsCreated, connectionsReused, fullContextRequests, deltaRequests, websocketFailures, sseFallbacks } = stats;
    const counts = { requests, connectionsCreated, connectionsReused, fullContextRequests, deltaRequests, websocketFailures, sseFallbacks };
    if (requests === connectionsCreated + connectionsReused && requests === fullContextRequests + deltaRequests &&
        Object.values(counts).every(n => Number.isSafeInteger(n) && n >= 0)) return counts;
  } catch {
    // Even a throwing getter is just a missing sample.
  }
}

type Snapshot = ReturnType<typeof snapshot>;

export const unknownWebSocket = { connection: "unknown", context: "unknown" } as const;

// Socket reuse and sending a continuation are independent. A reused socket can
// still send the whole input, for instance when the prompt prefix changes.
export function webSocketDelta(before: Snapshot, after: Snapshot) {
  if (!before || !after || after.requests - before.requests !== 1 ||
      after.websocketFailures !== before.websocketFailures || after.sseFallbacks !== before.sseFallbacks) return unknownWebSocket;
  const created = after.connectionsCreated - before.connectionsCreated;
  const reused = after.connectionsReused - before.connectionsReused;
  const full = after.fullContextRequests - before.fullContextRequests;
  const delta = after.deltaRequests - before.deltaRequests;
  if (Math.min(created, reused, full, delta) < 0) return unknownWebSocket;
  return { connection: created ? "new" : "reused", context: full ? "full" : "delta" } as const;
}
