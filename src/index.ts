import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerCompactionRecovery } from "./session/compaction-recovery.js";
import { registerCompactionWatch } from "./session/compaction-watch.js";
import registerPromptGuidance from "./session/prompt-guidance.js";
import { registerProviderTrace } from "./session/provider-trace.js";
import { registerRequestRecovery } from "./session/request-recovery.js";
import { registerStallWatch } from "./session/stall-watch.js";
import registerInterface from "./styling/index.js";
import registerWorkers from "./workers/index.js";

/** One package entrypoint; feature modules retain their own state and cleanup. */
export default function registerDankhole(pi: ExtensionAPI): void {
  const monitor = registerStallWatch(pi);
  registerCompactionWatch(pi);
  registerWorkers(pi, monitor);
  registerInterface(pi);
  registerPromptGuidance(pi);
  registerProviderTrace(pi);
  registerRequestRecovery(pi);
  // Let the stall monitor and worker delivery observe the start before awaiting a summary.
  registerCompactionRecovery(pi);
}
