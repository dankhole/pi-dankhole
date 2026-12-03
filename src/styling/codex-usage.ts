import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";

export type CodexUsageWindow = { usedPercent: number; windowDurationMins?: number; resetsAt?: number };

const TIMEOUT_MS = 5_000;
const MAX_STDOUT_CHARS = 256 * 1024;

async function accessible(path: string, mode: number): Promise<boolean> {
  try {
    await access(path, mode);
    return true;
  } catch {
    return false;
  }
}

// The official npm launcher spawns a second process. Resolve its native payload
// directly so cancellation owns the actual server (especially on Windows).
async function npmBinary(root: string): Promise<string | undefined> {
  const { platform, arch } = process;
  if (arch !== "x64" && arch !== "arm64") return;
  const target = `${arch === "x64" ? "x86_64" : "aarch64"}-${
    platform === "win32" ? "pc-windows-msvc" : platform === "darwin" ? "apple-darwin" : "unknown-linux-musl"
  }`;
  const pkg = `codex-${platform === "android" ? "linux" : platform}-${arch}`;
  const executable = platform === "win32" ? "codex.exe" : "codex";
  for (const packageRoot of [join(root, "node_modules", "@openai", pkg), join(dirname(root), pkg), root]) {
    const binary = join(packageRoot, "vendor", target, "bin", executable);
    if (await accessible(binary, constants.X_OK)) return binary;
  }
}

async function findCodex(signal: AbortSignal): Promise<string | undefined> {
  const windows = process.platform === "win32";
  for (const entry of (process.env.PATH ?? "").split(delimiter)) {
    if (signal.aborted) return;
    const dir = windows ? entry.replace(/^"(.*)"$/, "$1") : entry;
    // Don't search the current working directory implicitly via relative/empty entries.
    if (!isAbsolute(dir)) continue;
    const executable = join(dir, windows ? "codex.exe" : "codex");
    if (windows) {
      if (await accessible(executable, constants.X_OK)) return executable;
      if (!(await accessible(join(dir, "codex.cmd"), constants.F_OK))) continue;
      // npm global prefix or local node_modules/.bin. Never execute the shim.
      const modules = basename(dir).toLowerCase() === ".bin" ? dirname(dir) : join(dir, "node_modules");
      const root = join(modules, "@openai", "codex");
      if (!(await accessible(join(root, "bin", "codex.js"), constants.F_OK))) continue;
      const binary = await npmBinary(root);
      if (binary) return binary;
    } else if (await accessible(executable, constants.X_OK)) {
      const resolved = await realpath(executable);
      const root = dirname(dirname(resolved));
      if (basename(root) === "codex" && basename(dirname(root)) === "@openai"
        && resolved === join(root, "bin", "codex.js")) {
        const binary = await npmBinary(root);
        if (binary) return binary;
      } else {
        return executable;
      }
    }
  }
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function parseRateLimits(result: Record<string, unknown>): CodexUsageWindow[] {
  const buckets = object(result.rateLimitsByLimitId);
  const legacy = object(result.rateLimits);
  // Older single-bucket responses can omit the ID. In the multi-bucket format
  // an unlabeled fallback is ambiguous, so require the aggregate's explicit ID.
  const legacyIsAggregate = legacy && (legacy.limitId === "codex"
    || (!buckets && legacy.limitId == null && legacy.limitName == null));
  const bucket = buckets?.codex == null ? (legacyIsAggregate ? legacy : undefined) : object(buckets.codex);
  if (!bucket || (bucket.limitId != null && bucket.limitId !== "codex") || bucket.normalModelSlug != null) return [];

  const windows: CodexUsageWindow[] = [];
  for (const value of [bucket.primary, bucket.secondary]) {
    const window = object(value);
    if (!window) continue;
    const { usedPercent, windowDurationMins, resetsAt } = window;
    if (typeof usedPercent !== "number" || !Number.isFinite(usedPercent) || usedPercent < 0) continue;
    const parsed: CodexUsageWindow = { usedPercent };
    if (typeof windowDurationMins === "number" && Number.isSafeInteger(windowDurationMins) && windowDurationMins > 0) {
      parsed.windowDurationMins = windowDurationMins;
    }
    if (typeof resetsAt === "number" && Number.isSafeInteger(resetsAt) && resetsAt > 0) parsed.resetsAt = resetsAt;
    windows.push(parsed);
  }
  return windows;
}

/** One stdio request using Codex's own login; resetsAt is Unix seconds. */
export async function readCodexUsage(signal: AbortSignal): Promise<CodexUsageWindow[]> {
  if (signal.aborted) return [];
  return new Promise((resolve) => {
    const lookup = new AbortController();
    // stderr is ignored (not buffered, passed through, or logged).
    let stopServer: (() => void) | undefined;
    let settled = false;
    const timer = setTimeout(() => finish(), TIMEOUT_MS);
    const abort = () => finish();
    signal.addEventListener("abort", abort, { once: true });

    function finish(windows: CodexUsageWindow[] = []) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      lookup.abort();
      stopServer?.();
      resolve(windows);
    }

    void findCodex(lookup.signal).then((executable) => {
      if (settled || !executable) return finish();
      const server = spawn(executable, ["app-server", "--listen", "stdio://"], {
        cwd: homedir(),
        shell: false,
        windowsHide: true,
        stdio: ["pipe", "pipe", "ignore"],
      });
      stopServer = () => {
        server.stdin.destroy();
        server.stdout.destroy();
        try {
          if (server.exitCode === null && server.signalCode === null) server.kill("SIGKILL");
        } catch { /* The server may already be gone. */ }
      };
      const fail = () => finish();
      server.once("error", fail);
      server.once("close", fail);
      server.stdin.once("error", fail);
      server.stdout.once("error", fail);
      server.stdout.once("end", fail);

      let expectedId = 0;
      let pending = "";
      let chars = 0;
      const send = (message: object) => server.stdin.write(`${JSON.stringify(message)}\n`);
      server.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        if (settled) return;
        chars += chunk.length;
        if (chars > MAX_STDOUT_CHARS) return fail();
        pending += chunk;
        try {
          let start = 0;
          for (let newline = pending.indexOf("\n"); newline !== -1; newline = pending.indexOf("\n", start)) {
            const line = pending.slice(start, newline);
            start = newline + 1;
            if (!line.trim()) continue;
            const message = object(JSON.parse(line));
            if (message?.id !== expectedId || "method" in message) continue;
            const result = object(message.result);
            if (!result || "error" in message) return fail();
            if (expectedId === 1) return finish(parseRateLimits(result));
            expectedId = 1;
            send({ method: "initialized", params: {} });
            send({ method: "account/rateLimits/read", id: 1 });
          }
          pending = pending.slice(start);
        } catch {
          fail();
        }
      });
      send({ method: "initialize", id: 0, params: {
        clientInfo: { name: "pi_dankhole", title: "Pi Dankhole", version: "0.1.0" },
      } });
    }).catch(() => finish());
  });
}
