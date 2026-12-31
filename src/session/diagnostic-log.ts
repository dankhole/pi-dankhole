import { appendFileSync, renameSync, statSync } from "node:fs";

const MAX_LOG_BYTES = 512 * 1024;

/** One bounded, local JSONL log plus a single rotated backup per diagnostic. */
export function appendDiagnostic(path: string, row: object): void {
  const line = JSON.stringify(row) + "\n";
  if ((statSync(path, { throwIfNoEntry: false })?.size ?? 0) + Buffer.byteLength(line) > MAX_LOG_BYTES) {
    try {
      renameSync(path, `${path}.previous`);
    } catch (error) {
      // Another enabled Pi can have rotated the shared file since our stat.
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
  }
  appendFileSync(path, line, { encoding: "utf8", mode: 0o600 });
}
