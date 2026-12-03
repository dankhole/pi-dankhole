import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { homedir } from "node:os";
import { join, parse } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { readCodexUsage } from "../../src/styling/codex-usage.ts";

const windows = process.platform === "win32";
const pathEntry = join(parse(process.execPath).root, "quota fixture & space");
const executable = join(pathEntry, windows ? "codex.exe" : "codex");
const aggregate = { limitId: "codex", primary: { usedPercent: 17, windowDurationMins: 300, resetsAt: 1_800_000_000 } };

function fixture(t, { files = [executable], spawnError = false, lookup } = {}) {
  const messages = [];
  const kills = [];
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), exitCode: null, signalCode: null,
    kill: (signal) => kills.push(signal),
  });
  let launched;
  const ready = new Promise((resolve) => { launched = resolve; });
  const spawn = t.mock.method(childProcess, "spawn", () => {
    if (spawnError) throw new Error("No executable");
    launched();
    return child;
  });
  t.mock.method(fs, "access", async (path) => {
    await lookup;
    if (!files.includes(path)) throw new Error("Missing fixture file");
  });
  t.mock.method(fs, "realpath", async (path) => path);
  syncBuiltinESMExports();
  const originalPath = process.env.PATH;
  process.env.PATH = windows ? `"${pathEntry}"` : pathEntry;
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    child.stdin.destroy();
    child.stdout.destroy();
  });
  child.stdin.setEncoding("utf8").on("data", (chunk) => {
    for (const line of chunk.trimEnd().split("\n")) messages.push(JSON.parse(line));
  });
  return {
    child, kills, messages, ready, spawn,
    raw: (line) => child.stdout.write(line),
    reply: (message) => child.stdout.write(`${JSON.stringify(message)}\r\n`),
  };
}

test("starts explicit stdio in the home directory and returns only the two main Codex windows", async (t) => {
  const helper = fixture(t);
  const usage = readCodexUsage(new AbortController().signal);
  await helper.ready;
  assert.deepEqual(helper.spawn.mock.calls[0].arguments, [executable, ["app-server", "--listen", "stdio://"], {
    cwd: homedir(), shell: false, windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
  }]);
  assert.deepEqual(helper.messages.map(({ method, id }) => [method, id]), [["initialize", 0]]);
  assert.equal(helper.messages[0].params.clientInfo.name, "pi_dankhole");
  helper.reply({ method: "account/rateLimits/updated", params: { rateLimits: aggregate } });
  helper.reply({ id: 1, result: { rateLimits: aggregate } }); // Not yet requested.
  helper.raw('{"id":0,"res');
  assert.equal(helper.messages.length, 1);
  helper.raw('ult":{}}\r\n');
  assert.deepEqual(helper.messages.slice(1), [{ method: "initialized", params: {} }, { method: "account/rateLimits/read", id: 1 }]);
  helper.reply({ id: 1, result: {
    rateLimits: { limitId: "codex", primary: { usedPercent: 99 } },
    rateLimitsByLimitId: {
      model: { limitId: "model", primary: { usedPercent: 100 } },
      codex: { ...aggregate, secondary: { usedPercent: 0, windowDurationMins: 10080, resetsAt: null } },
    },
  } });
  assert.deepEqual(await usage, [aggregate.primary, { usedPercent: 0, windowDurationMins: 10080 }]);
  assert.deepEqual(helper.kills, ["SIGKILL"]);
  assert.ok(helper.child.stdin.destroyed && helper.child.stdout.destroyed);
});

for (const { name, result, expected } of [
  { name: "legacy aggregate", result: { rateLimits: aggregate, rateLimitsByLimitId: { model: {} } }, expected: [aggregate.primary] },
  { name: "unlabeled legacy aggregate", result: { rateLimits: { primary: aggregate.primary, secondary: { usedPercent: "10" } } }, expected: [aggregate.primary] },
  { name: "model-only limits", result: { rateLimits: { ...aggregate, limitId: "codex_other" }, rateLimitsByLimitId: { codex_other: aggregate } }, expected: [] },
  { name: "unlabeled fallback with a model bucket", result: { rateLimits: { primary: aggregate.primary }, rateLimitsByLimitId: { codex_other: aggregate } }, expected: [] },
  { name: "model-named legacy limit", result: { rateLimits: { primary: aggregate.primary, limitName: "codex_other" } }, expected: [] },
  { name: "conflicting canonical bucket", result: { rateLimitsByLimitId: { codex: { ...aggregate, limitId: "codex_other" } } }, expected: [] },
  { name: "invalid window fields", result: { rateLimits: { limitId: "codex", primary: { usedPercent: -1 }, secondary: { usedPercent: 100, resetsAt: "tomorrow", windowDurationMins: -5 } } }, expected: [{ usedPercent: 100 }] },
]) {
  test(`parses ${name}`, async (t) => {
    const helper = fixture(t);
    const usage = readCodexUsage(new AbortController().signal);
    await helper.ready;
    helper.reply({ id: 0, result: {} });
    helper.reply({ id: 1, result });
    assert.deepEqual(await usage, expected);
  });
}

for (const { name, act } of [
  { name: "initialize RPC error", act: (h) => h.reply({ id: 0, error: { code: -32603 } }) },
  { name: "quota RPC error", act: (h) => { h.reply({ id: 0, result: {} }); h.reply({ id: 1, error: { code: -32600 } }); } },
  { name: "malformed JSON", act: (h) => h.raw("{malformed\n") },
  { name: "oversized output without a newline", act: (h) => h.raw("x".repeat(300_000)) },
  { name: "spawn error event", act: (h) => h.child.emit("error", new Error("ENOENT")) },
  { name: "closed stdin", act: (h) => h.child.stdin.emit("error", new Error("EPIPE")) },
  { name: "closed stdout", act: (h) => h.child.stdout.end() },
  { name: "early process exit", act: (h) => { h.child.exitCode = 1; h.child.emit("close", 1); } },
]) {
  test(`handles ${name}`, async (t) => {
    const helper = fixture(t);
    const usage = readCodexUsage(new AbortController().signal);
    await helper.ready;
    act(helper);
    assert.deepEqual(await usage, []);
    assert.deepEqual(helper.kills, helper.child.exitCode === null ? ["SIGKILL"] : []);
  });
}

test("missing CLI or synchronous launch failure are unavailable", async (t) => {
  await t.test("missing CLI", async (t) => {
    const helper = fixture(t, { files: [] });
    assert.deepEqual(await readCodexUsage(new AbortController().signal), []);
    assert.equal(helper.spawn.mock.callCount(), 0);
  });
  await t.test("launch failure", async (t) => {
    const helper = fixture(t, { spawnError: true });
    assert.deepEqual(await readCodexUsage(new AbortController().signal), []);
    assert.equal(helper.spawn.mock.callCount(), 1);
  });
});

test("pre-abort and abort during lookup never launch", async (t) => {
  const { promise, resolve } = Promise.withResolvers();
  const helper = fixture(t, { lookup: promise });
  assert.deepEqual(await readCodexUsage(AbortSignal.abort()), []);
  const controller = new AbortController();
  const usage = readCodexUsage(controller.signal);
  controller.abort();
  assert.deepEqual(await usage, []);
  resolve();
  await new Promise((done) => setImmediate(done));
  assert.equal(helper.spawn.mock.callCount(), 0);
});

test("aborting an in-flight read stops its server", async (t) => {
  const helper = fixture(t);
  const controller = new AbortController();
  const usage = readCodexUsage(controller.signal);
  await helper.ready;
  helper.reply({ id: 0, result: {} });
  controller.abort();
  assert.deepEqual(await usage, []);
  assert.deepEqual(helper.kills, ["SIGKILL"]);
});

test("a silent server is terminated at the overall deadline", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const helper = fixture(t);
  const usage = readCodexUsage(new AbortController().signal);
  await helper.ready;
  t.mock.timers.tick(5_000);
  assert.deepEqual(await usage, []);
  assert.deepEqual(helper.kills, ["SIGKILL"]);
});

test("Windows npm shim resolves to the packaged native binary without a shell", { skip: !windows || !["x64", "arm64"].includes(process.arch) }, async (t) => {
  const root = join(pathEntry, "node_modules", "@openai", "codex");
  const target = process.arch === "x64" ? "x86_64" : "aarch64";
  const binary = join(root, "node_modules", "@openai", `codex-win32-${process.arch}`, "vendor", `${target}-pc-windows-msvc`, "bin", "codex.exe");
  const helper = fixture(t, { files: [join(pathEntry, "codex.cmd"), join(root, "bin", "codex.js"), binary] });
  const controller = new AbortController();
  const usage = readCodexUsage(controller.signal);
  await helper.ready;
  assert.equal(helper.spawn.mock.calls[0].arguments[0], binary);
  assert.equal(helper.spawn.mock.calls[0].arguments[2].shell, false);
  controller.abort();
  assert.deepEqual(await usage, []);
});
