import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  type ExtensionAPI, type ExtensionContext, getAgentDir, getLatestCompactionEntry, type SessionBeforeCompactEvent,
} from "@earendil-works/pi-coding-agent";
import { loadRecoverySettings } from "../settings/interface.js";
import { inChildSessionContext } from "../workers/child-context.js";
import { CHECKPOINT_MARKER, runCodexSummary } from "./compaction-summary.js";
import { appendDiagnostic } from "./diagnostic-log.js";
import { isCodexModel } from "./recovery-policy.js";
import { bestEffort } from "./stall-timing.js";

interface Activation {
  controller: AbortController;
  logFailed: boolean;
}

interface Session {
  id: string;
  manager: ExtensionContext["sessionManager"];
  saved: boolean;
  override?: boolean;
  logPath?: string;
  active?: Activation;
}

function apply(session: Session, override?: boolean) {
  session.override = override;
  if (override ?? session.saved) {
    session.active ??= { controller: new AbortController(), logFailed: false };
  } else {
    const previous = session.active;
    session.active = undefined;
    previous?.controller.abort();
  }
}

function diagnostics(path: string, capture: Activation, ctx: ExtensionContext) {
  let operation: string | undefined;
  return (metadata: object) => {
    if (capture.logFailed) return;
    try {
      if (!operation) {
        operation = randomUUID();
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      }
      appendDiagnostic(path, { schema: 1, operation, at: new Date().toISOString(), ...metadata });
    } catch {
      capture.logFailed = true;
      if (!capture.controller.signal.aborted) bestEffort(() => ctx.ui.notify("Compaction recovery is still on, but logging stopped: write failed.", "warning"));
    }
  };
}

/** Pi skips cumulative file details for fromHook checkpoints. Restore only our own, even after /off. */
function carryFileLists({ branchEntries, preparation }: SessionBeforeCompactEvent) {
  if (!preparation.previousSummary) return;
  const previous = getLatestCompactionEntry(branchEntries);
  if (!previous?.fromHook || previous.summary !== preparation.previousSummary) return;
  const data = previous.details;
  if (!data || typeof data !== "object" || !(CHECKPOINT_MARKER in data) || data[CHECKPOINT_MARKER] !== true) return;
  const add = (paths: unknown, target: Set<string>) => {
    if (Array.isArray(paths)) for (const path of paths) if (typeof path === "string") target.add(path);
  };
  if ("readFiles" in data) add(data.readFiles, preparation.fileOps.read);
  if ("modifiedFiles" in data) add(data.modifiedFiles, preparation.fileOps.edited);
}

export function registerCompactionRecovery(pi: ExtensionAPI): void {
  if (inChildSessionContext()) return;
  let session: Session | undefined;
  const stop = () => {
    const previous = session;
    session = undefined;
    previous?.active?.controller.abort();
  };
  const current = (ctx: ExtensionContext) => session?.manager === ctx.sessionManager
    && session.id === ctx.sessionManager.getSessionId() ? session : undefined;

  pi.on("session_start", (_event, ctx) => {
    stop();
    const { recoverCompactions, recoveryDiagnostics } = loadRecoverySettings();
    session = {
      id: ctx.sessionManager.getSessionId(), manager: ctx.sessionManager, saved: recoverCompactions,
      logPath: recoveryDiagnostics ? join(getAgentDir(), "diagnostics", "codex-compaction.jsonl") : undefined,
    };
    apply(session);
  });
  pi.on("session_shutdown", stop);
  pi.registerCommand("compaction-recovery", {
    description: "Codex compaction recovery for this session (on|off|reset|status; saved default in /dankhole)",
    handler: async (args, ctx) => {
      const state = current(ctx);
      if (!state) return;
      const action = args.trim().toLowerCase() || "status";
      if (action === "on" || action === "off") apply(state, action === "on");
      else if (action === "reset") apply(state);
      else if (action !== "status") {
        bestEffort(() => ctx.ui.notify("Usage: /compaction-recovery [on|off|reset|status]", "warning"));
        return;
      }
      const override = state.override === undefined ? "none" : state.override ? "on" : "off";
      const log = !state.logPath ? "off" : !state.active ? "inactive" : state.active.logFailed ? "logging stopped" : state.logPath;
      const text = `Compaction recovery is ${state.active ? "on" : "off"} `
        + `(saved default: ${state.saved ? "on" : "off"}; session override: ${override}). Diagnostics: ${log}`;
      bestEffort(() => ctx.ui.notify(text, state.active?.logFailed ? "warning" : "info"));
    },
  });

  pi.on("session_before_compact", async (event, ctx) => {
    carryFileLists(event);
    const state = current(ctx);
    if (!state?.active) return;
    const capture = state.active;
    const model = ctx.model;
    if (!model || !isCodexModel(model)) return;
    const signal = AbortSignal.any([event.signal, capture.controller.signal]);
    if (signal.aborted) return { cancel: true };
    const record = state.logPath && !capture.logFailed ? diagnostics(state.logPath, capture, ctx) : undefined;
    return runCodexSummary(pi, ctx, model, event, signal, record);
  });
}
