import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { appendDiagnostic } from "./diagnostic-log.js";

export function isCodexModel(model?: { provider: string; api: string }): boolean {
  return model?.provider === "openai-codex" && model.api === "openai-codex-responses";
}

// A terminal error may quote a transient error. ECONNABORTED, unlike an
// AbortError, is a socket failure and is eligible for Pi's native retry.
export function terminalRecoveryError(message = "", status?: number) {
  if (/cancel|(?<!econn)abort/i.test(message)) return "cancelled";
  if (/blocked|content[_ -]?policy/i.test(message)) return "blocked";
  if (status === 402 || /usage[_ -]?limit|quota|billing|out of budget|\b402\b/i.test(message)) return "quota";
  if (status === 401 || status === 403 || /\b(?:401|403)\b|auth|forbidden|denied|invalid[_ -]?(?:api[_ -]?key|token)|token.{0,30}expir/i.test(message)) return "auth";
  if (/certificate|self[_ -]signed|unable_to_verify_leaf_signature|invalid[_ -]?url|unsupported protocol/i.test(message)) return "configuration";
  if ((status && status >= 400 && status < 500 && ![408, 409, 425, 429].includes(status))
    || /\b(?:400|404|413|422)\b|bad request|invalid[_ -]?request|context[_ -]?length[_ -]?exceeded|model[_ -]?not[_ -]?found/i.test(message)) return "invalid_request";
  return undefined;
}

// This decides whether to change transport, NOT whether to retry. Use a narrower
// list than Pi's transient classifier: a generic 5xx or busy server isn't evidence
// of a broken stream. A provider error can also quote an earlier network error.
const EXCLUDED = /block|rate[ _-]?limit|api[ _-]?key|policy|too (?:big|large|long)|context[ _-]?length|\b429\b/i;
const CLOSE_CODE = /\bwebsocket closed\s+\(?(\d{4})\b/i;
const TRANSIENT_CLOSE_CODES = new Set(["1001", "1005", "1006", "1011", "1012", "1013", "1014"]);
const TRANSPORT_ERRORS = [
  /\bwebsocket (?:idle timeout|connect timeout|error|closed|stream closed)\b/i,
  /\b(?:ECONNRESET|ECONNABORTED|ECONNREFUSED|ETIMEDOUT|EPIPE)\b/,
  /\b(?:network error|connection (?:error|refused|lost|closed|reset by peer)|other side closed|socket hang up|socket connection was closed|fetch failed)\b/i,
  /\b(?:stream (?:was interrupted|disconnected before completion|ended without|ended before a terminal response event)|request (?:timeout|timed out))\b/i,
  /^terminated\b/i,
];

export function isRecoverableTransportError(message?: string): boolean {
  if (!message || terminalRecoveryError(message) || EXCLUDED.test(message)) return false;
  const closeCode = CLOSE_CODE.exec(message)?.[1];
  if (closeCode && !TRANSIENT_CLOSE_CODES.has(closeCode)) return false;
  return TRANSPORT_ERRORS.some(pattern => pattern.test(message));
}

type RecoveryEvent = "switch" | "completed" | "failed" | "cancelled" | "unsupported";

/** Only fixed event names and locally generated correlation IDs reach disk. */
export function createRecoveryReporter(scope: "chat" | "worker", diagnostics: boolean): (event: RecoveryEvent) => void {
  let operation: string | undefined;
  let started = 0;
  return event => {
    if (!diagnostics) return;
    try {
      if (!operation) {
        operation = randomUUID();
        started = performance.now();
      }
      const dir = join(getAgentDir(), "diagnostics");
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      appendDiagnostic(join(dir, "codex-recovery.jsonl"), {
        schema: 1, at: new Date().toISOString(), scope, operation, event, elapsedMs: Math.round(performance.now() - started),
      });
      if (event !== "switch") operation = undefined;
    } catch {
      // Never let local storage trouble prevent the provider call or its cleanup.
      diagnostics = false;
    }
  };
}
