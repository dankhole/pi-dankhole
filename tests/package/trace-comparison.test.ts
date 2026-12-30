import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("../../scripts/compare-provider-traces.mjs", import.meta.url));
let scratch: string;
beforeEach(() => { scratch = mkdtempSync(join(tmpdir(), "trace-comparison-")); });
afterEach(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 5 }));

function trace(name: string, ...lines: unknown[]) {
  const path = join(scratch, name);
  writeFileSync(path, lines.map(line => typeof line === "string" ? line : JSON.stringify(line)).join("\r\n"));
  return path;
}

function compare(...paths: string[]) {
  const { status, stdout, stderr } = spawnSync(process.execPath, [script, ...paths], { encoding: "utf8", windowsHide: true });
  expect(stdout + stderr).not.toContain("PRIVATE");
  return { status, stdout, stderr };
}

const base = { schema: 1, capture: "PRIVATE_CAPTURE", result: "toolUse", blocked: false, responseId: "PRIVATE_ID" };
const first = { ...base, sequence: 1, worker: { trigger: "user", launches: 0, notifications: 0 }, websocket: { connection: "new", context: "full" } };
const second = { ...base, sequence: 2, worker: { trigger: "tool", launches: 1, notifications: 0 }, websocket: { connection: "reused", context: "delta" } };
const third = { ...base, sequence: 3, worker: { trigger: "notification", launches: 1, notifications: 1, startedByNotification: true },
  websocket: { previousResponseIdPresent: true } };
const block = { result: "error", blocked: true };

describe("offline provider trace comparison", () => {
  it("compares matched synthetic turns, distinguishes final errors, and joins rotation by capture and sequence", () => {
    const previous = trace("previous", first, { ...second, ...block });
    const current = trace("current", { ...third, ...block }, { ...third, sequence: 4, blocked: true },
      { ...first, capture: "PRIVATE_OTHER", ...block }, { ...first, capture: "PRIVATE_OTHER", sequence: 3 });
    const { status, stdout } = compare(current, previous, previous);
    expect(status).toBe(0);
    expect(stdout).toContain("Captures: 2; skipped: 0; duplicates: 2");
    expect(stdout).toMatch(/All turns +3 \/ +6 +50\.00%/);
    expect(stdout).toMatch(/Worker context: absent +1 \/ +3/);
    expect(stdout).toMatch(/Worker context: present +2 \/ +3/);
    expect(stdout).toMatch(/WS history: delta +1 \/ +1/);
    expect(stdout).toMatch(/WS connection: new +1 \/ +3/);
    expect(stdout).toMatch(/After block: notification +1 \/ +2/);
    expect(stdout).toMatch(/Worker-started run: yes +1 \/ +2/);
    expect(stdout).toMatch(/Previous ID observed: yes +1 \/ +2/);
    expect(stdout).not.toContain("After block: user");
  });

  it("does not treat an earlier blocked attempt as the final error or pool legacy estimates", () => {
    const { stdout } = compare(trace("mixed", { ...first, ...block, finalBlocked: false },
      { ...second, ...block, finalBlocked: true }, { ...third, finalBlocked: false },
      { ...first, capture: "older", ...block }));
    const [current, legacy] = stdout.split("Legacy estimates:");
    expect(current).toMatch(/All turns +1 \/ +3/);
    expect(current).not.toContain("After block: tool");
    expect(current).toMatch(/After block: notification +0 \/ +1/);
    expect(legacy).toMatch(/All turns +1 \/ +1/);
  });

  it("separates missing or unsupported metadata from evidence of no workers", () => {
    const { status, stdout } = compare(trace("PRIVATE_FILE", { ...base, sequence: 1, ...block }, "PRIVATE_TRUNCATED",
      { ...base, sequence: 2, worker: { trigger: "PRIVATE", notifications: 0 }, websocket: { connection: "PRIVATE" } },
      { ...base, sequence: 3, schema: 2 }));
    expect(status).toBe(0);
    expect(stdout).toContain("skipped: 2");
    expect(stdout).toMatch(/Worker context: unknown +1 \/ +2/);
    expect(stdout).toMatch(/After block: unknown +0 \/ +1/);
    expect(stdout).toMatch(/WS connection: unknown +1 \/ +2/);
  });

  it("fails without echoing private paths or contents on unreadable or incompatible input", () => {
    expect(compare(join(scratch, "PRIVATE_MISSING")).status).toBe(1);
    expect(compare(trace("other", "PRIVATE", { schema: 1 })).status).toBe(1);
    expect(compare().status).toBe(1);
  });
});
