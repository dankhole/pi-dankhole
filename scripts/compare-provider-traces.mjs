// Read-only comparison of /provider-trace JSONL files. Never print input values,
// paths, identifiers or parse errors: even an accidentally supplied file is private.
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";

const results = new Set(["stop", "toolUse", "length", "aborted", "error"]);
const known = (value, choices) => choices.includes(value) ? value : "unknown";
const count = value => Number.isSafeInteger(value) && value >= 0;
const flag = value => typeof value === "boolean" ? (value ? "yes" : "no") : "unknown";

function observation(row) {
  if (row?.schema !== 1 || typeof row.capture !== "string" || !row.capture ||
      !count(row.sequence) || !row.sequence || typeof row.blocked !== "boolean" || !results.has(row.result)) return;
  const { launches, notifications, trigger } = row.worker ?? {};
  const activity = (count(launches) && launches > 0) || (count(notifications) && notifications > 0)
    ? "present" : launches === 0 && notifications === 0 ? "absent" : "unknown";
  return {
    // Old captures only record whether any internal attempt was blocked.
    legacy: typeof row.finalBlocked !== "boolean",
    blocked: row.result === "error" && (typeof row.finalBlocked === "boolean" ? row.finalBlocked : row.blocked),
    activity,
    trigger: known(trigger, ["notification", "user", "tool", "other"]),
    notificationStart: flag(row.worker?.startedByNotification),
    previousId: flag(row.websocket?.previousResponseIdPresent),
    connection: known(row.websocket?.connection, ["new", "reused"]),
    context: known(row.websocket?.context, ["full", "delta"]),
  };
}

async function compare(files) {
  const captures = new Map();
  let skipped = 0;
  let duplicates = 0;
  for (const file of files) {
    const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
    for await (const line of lines) {
      if (!line.trim()) continue;
      let row;
      try { row = JSON.parse(line); } catch { skipped++; continue; }
      const sample = observation(row);
      if (!sample) { skipped++; continue; }
      if (!captures.has(row.capture)) captures.set(row.capture, new Map());
      const turns = captures.get(row.capture);
      if (turns.has(row.sequence)) { duplicates++; continue; }
      turns.set(row.sequence, sample);
    }
  }

  console.log(`Captures: ${captures.size}; skipped: ${skipped}; duplicates: ${duplicates}`);
  if (!captures.size) {
    console.error("No compatible provider trace rows.");
    process.exitCode = 1;
    return;
  }
  report(captures, false);
  report(captures, true);
}

function report(captures, legacy) {
  const groups = new Map();
  function add(label, blocked) {
    if (!groups.has(label)) groups.set(label, { total: 0, blocked: 0 });
    const group = groups.get(label);
    group.total++;
    if (blocked) group.blocked++;
  }
  for (const turns of captures.values()) {
    for (const [sequence, sample] of turns) {
      if (sample.legacy !== legacy) continue;
      const { blocked, activity, trigger, connection, context } = sample;
      add("All turns", blocked);
      add(`Worker context: ${activity}`, blocked);
      add(`Last input: ${trigger}`, blocked);
      add(`Worker-started run: ${sample.notificationStart}`, blocked);
      add(`WS connection: ${connection}`, blocked);
      add(`WS history: ${context}`, blocked);
      add(`Previous ID observed: ${sample.previousId}`, blocked);
      // Never join across a rotation gap, a different capture, or a missing row.
      const previous = turns.get(sequence - 1);
      if (previous?.blocked && previous.legacy === legacy) add(`After block: ${trigger}`, blocked);
    }
  }
  if (!groups.size) return;
  console.log(legacy ? "Legacy estimates: error with block evidence on any attempt" : "Final Codex request blocks");
  console.log("Group                         Blocked / turns     Rate");
  for (const label of [...groups.keys()].sort()) {
    const { blocked, total } = groups.get(label);
    const rate = (100 * blocked / total).toFixed(2);
    console.log(`${label.padEnd(29)} ${String(blocked).padStart(7)} / ${String(total).padStart(5)} ${rate.padStart(7)}%`);
  }
}

const files = process.argv.slice(2);
if (!files.length) {
  console.error("Usage: node scripts/compare-provider-traces.mjs <trace.jsonl> [other files...]");
  process.exitCode = 1;
} else {
  try { await compare(files); } catch {
    console.error("Could not read a provider trace. Check the input files.");
    process.exitCode = 1;
  }
}
