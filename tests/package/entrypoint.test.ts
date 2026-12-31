import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createEventBus, DefaultResourceLoader, type Extension, SettingsManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerProviderTrace } from "../../src/session/provider-trace.js";
import { runInChildSessionContext } from "../../src/workers/child-context.js";
import { ctx } from "../workers/helpers/boot-extension.js";

// A cold Pi loader transpiles the full extension; under parallel Windows test
// load this took 5–7 seconds, while the same assertions passed in isolation.
vi.setConfig({ testTimeout: 15_000 });

const packageRoot = fileURLToPath(new URL("../../", import.meta.url));
const managerKey = Symbol.for("pi-subagents:manager");
let scratch: string;
let priorCwd: string;
let priorManager: unknown;
const activations: Extension[] = [];

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), "pi-dankhole-package-"));
  priorCwd = process.cwd();
  priorManager = Reflect.get(globalThis, managerKey);
  Reflect.deleteProperty(globalThis, managerKey);
  process.chdir(scratch);
  vi.stubEnv("PI_CODING_AGENT_DIR", scratch);
  vi.stubEnv("HOME", scratch);
});

afterEach(async () => {
  for (const extension of activations.splice(0).reverse()) {
    for (const handler of extension.handlers.get("session_shutdown") ?? []) {
      await handler({ type: "session_shutdown", reason: "quit" }, ctx());
    }
  }
  if (priorManager === undefined) Reflect.deleteProperty(globalThis, managerKey);
  else Reflect.set(globalThis, managerKey, priorManager);
  process.chdir(priorCwd);
  vi.unstubAllEnvs();
  // Worker shutdown launches a detached git prune. Windows keeps its cwd
  // locked until git exits, even after the extension's handler has resolved.
  await rm(scratch, { recursive: true, force: true, maxRetries: 10 });
});

async function loadPackage(traceOnly = false) {
  const loader = new DefaultResourceLoader({
    cwd: scratch, agentDir: scratch, settingsManager: SettingsManager.inMemory({}),
    ...(traceOnly ? { extensionFactories: [registerProviderTrace] } : { additionalExtensionPaths: [packageRoot] }),
    noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
  });
  await loader.reload();
  const loaded = loader.getExtensions();
  activations.push(...loaded.extensions);
  expect(loaded.errors).toEqual([]);
  expect(loaded.extensions).toHaveLength(1);
  return loaded.extensions[0];
}

describe("single package composition", () => {
  it("loads the manifest entrypoint with workers, questions and interface rendering", async () => {
    const extension = await loadPackage();
    expect(extension.resolvedPath).toBe(join(packageRoot, "src/index.ts"));
    expect([...extension.tools.keys()].sort()).toEqual(["Agent", "ask_user", "get_subagent_result", "resolve_question", "steer_subagent", "stop_subagent"]);
    expect([...extension.commands.keys()].sort()).toEqual(["agents", "compaction-recovery", "dankhole", "latest-input", "provider-trace", "q", "questions"]);
    expect(extension.handlers.has("provider_stream_event")).toBe(false);
    // Exercise opt-in under Pi's real loader, not just the direct factory. Its
    // pi-ai aliases need not expose the optional WebSocket debug subpath.
    const trace = extension.commands.get("provider-trace")!;
    await trace.handler("on", ctx());
    expect(extension.handlers.get("provider_stream_event")).toHaveLength(1);
    await trace.handler("off", ctx());
    expect(extension.handlers.has("provider_stream_event")).toBe(false);
    expect(extension.toolRenderers).toHaveLength(1);
    expect(extension.handlers.get("context_with_system")).toHaveLength(1);
    expect(extension.handlers.get("message_update")).toHaveLength(1);
    expect(extension.handlers.get("session_before_compact")).toHaveLength(3); // Deadline, worker delivery, then recovery.
    expect(extension.handlers.get("session_compact_failed")).toHaveLength(2);
    const questionRenderers = extension.tools.get("ask_user")!.definition;
    expect(extension.toolRenderers![0]("ask_user", () => questionRenderers)).toBe(questionRenderers);
    const resolution = extension.tools.get("resolve_question")!.definition;
    expect(resolution.exposure).toBe("model-only");
    expect(resolution.executionMode).toBe("sequential");
    expect(resolution.parameters.properties).toHaveProperty("user_message");
    expect(resolution.promptGuidelines?.join(" ")).toContain("Resolution never resends input or grants permission");
    expect(Reflect.get(globalThis, managerKey)).toMatchObject({ getRecord: expect.any(Function) });
    const schema = extension.tools.get("Agent")!.definition.parameters;
    expect(schema.properties).not.toHaveProperty("subagent_type");
    expect(schema.properties).not.toHaveProperty("allow_nested");
  });

  it("resolves the pinned Pi loader's own WebSocket counters and rejects a separate registry", async () => {
    // Exercise the same jiti aliases as a loaded extension, not Vitest's module registry.
    const probe = join(scratch, "probe.ts");
    const source = join(packageRoot, "src/session/provider-websocket.ts").replaceAll("\\", "/");
    await writeFile(probe, `
      import { loadWebSocketStats } from ${JSON.stringify(source)};
      export default function probe(pi) {
        pi.events.emit("probe", [loadWebSocketStats(), loadWebSocketStats(() => {})]);
      }`);
    const eventBus = createEventBus();
    const observed = vi.fn();
    eventBus.on("probe", observed);
    const loader = new DefaultResourceLoader({
      cwd: scratch, agentDir: scratch, settingsManager: SettingsManager.inMemory({}), eventBus,
      additionalExtensionPaths: [probe], noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    });
    await loader.reload();
    expect(loader.getExtensions().errors).toEqual([]);
    const api = import.meta.resolve("@earendil-works/pi-ai/api/openai-codex-responses");
    const getter = createRequire(import.meta.url)(fileURLToPath(api)).getOpenAICodexWebSocketDebugStats;
    expect(getter).toBeTypeOf("function");
    expect(observed).toHaveBeenCalledExactlyOnceWith([getter, undefined]);
  });

  it("records only sanitized Codex metadata, compares successes, and turns off on session boundaries", async () => {
    const extension = await loadPackage(true);
    const context = ctx();
    const command = extension.commands.get("provider-trace")!;
    const path = join(scratch, "diagnostics", "codex-provider.jsonl");
    const send = async (type: string, fields: Record<string, unknown> = {}) => {
      for (const handler of extension.handlers.get(type) ?? []) await handler({ type, ...fields }, context);
    };
    const api = "openai-codex-responses";
    const stream = (data: unknown) => send("provider_stream_event", { api, model: "gpt-6.3-astra", provider: "openai-codex", data });
    const message = (fields: object) => send("message_end", { message: {
      role: "assistant", api, provider: "openai-codex", model: "gpt-6.3-astra", content: [], ...fields,
    } });
    const payload = {
      model: "gpt-6.3-astra", stream: true, store: false, prompt_cache_key: "PRIVATE_SESSION",
      input: [{ role: "user", content: [{ type: "input_text", text: "PRIVATE_PROMPT" }, { type: "input_image", image_url: "PRIVATE_IMAGE" }] },
        { type: "function_call", name: "PRIVATE_TOOL", arguments: "PRIVATE_ARGUMENTS" }],
      tools: [{ name: "PRIVATE_TOOL", description: "PRIVATE_SCHEMA" }], reasoning: { effort: "medium" },
    };
    const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };

    await command.handler("status", context);
    expect(context.ui.notify).toHaveBeenLastCalledWith("Provider trace is off.", "info");
    expect(extension.handlers.has("provider_stream_event")).toBe(false);
    await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
    await command.handler("", context);
    expect(context.ui.notify).toHaveBeenLastCalledWith(expect.stringContaining("Provider trace is on"), "info");
    expect(extension.handlers.get("provider_stream_event")).toHaveLength(1);
    await command.handler("", context);
    expect(context.ui.notify).toHaveBeenLastCalledWith(expect.stringContaining("Provider trace is off"), "info");
    expect(extension.handlers.has("provider_stream_event")).toBe(false);
    await command.handler("on", context);
    await command.handler("on", context);
    expect(extension.handlers.get("provider_stream_event")).toHaveLength(1);
    await send("before_provider_request", { payload });
    await send("after_provider_response", { status: 429, headers: { "x-request-id": "req_retry", "set-cookie": "PRIVATE_COOKIE" } });
    await send("after_provider_response", { status: 200, headers: { "x-request-id": "req_valid" } });
    await stream({ type: "response.created", response: { id: "resp_created" } });
    await stream({ type: "response.output_text.delta", delta: "PRIVATE_OUTPUT" });
    await stream({ type: "response.failed", response: { error: { code: "blocked_example", type: "invalid_request_error", message: "PRIVATE_ERROR" } } });
    await message({ stopReason: "error", errorMessage: "Request blocked: PRIVATE_NORMALIZED_ERROR", usage: zero });

    await send("before_provider_request", { payload });
    await stream({ type: "error", code: "previous_response_not_found", message: "PRIVATE_RETRY" });
    await stream({ type: "response.completed", response: { id: "resp_success" } });
    await message({ stopReason: "stop", usage: { ...zero, input: 100, output: 10 } });
    const log = await readFile(path, "utf8");
    expect(log).not.toContain("PRIVATE_");
    const rows = log.trim().split("\n").map(line => JSON.parse(line));
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      sequence: 1, result: "error", responseId: "resp_created", httpCount: 2, firstHttpStatus: 429, lastHttpStatus: 200,
      httpRequestId: "req_valid", transport: "http", streamTerminal: "response.failed", inputTokens: 0, blocked: true,
      streamError: { code: "blocked_example", type: "invalid_request_error" },
      request: { jsonBytes: Buffer.byteLength(JSON.stringify(payload)), roles: { user: 1 }, toolDefinitions: 1, toolCalls: 1, imageCount: 1, reasoningEffort: "medium" },
    });
    expect(rows[1]).toMatchObject({ capture: rows[0].capture, sequence: 2, result: "stop", blocked: false,
      responseId: "resp_success", transport: "likely-websocket", inputTokens: 100, outputTokens: 10,
      streamTerminal: "response.completed", streamError: { code: "previous_response_not_found" },
    });
    await send("session_start", { reason: "reload" });
    expect(extension.handlers.has("provider_stream_event")).toBe(false);
    await message({ stopReason: "error", usage: zero });
    expect(await readFile(path, "utf8")).toBe(log);
  });

  it("rotates the local provider trace and removes capture hooks on storage failure", async () => {
    const extension = await loadPackage(true);
    const context = ctx();
    const command = extension.commands.get("provider-trace")!;
    const path = join(scratch, "diagnostics", "codex-provider.jsonl");
    await command.handler("on", context);
    await writeFile(path, "x".repeat(512 * 1024));
    const end = async () => {
      const handler = extension.handlers.get("message_end")!.at(-1)!;
      await handler({ type: "message_end", message: {
        role: "assistant", api: "openai-codex-responses", model: "gpt-6.2-sol", stopReason: "error",
        responseId: "invalid_id", errorMessage: "Request blocked", usage: { input: 0, output: 0 },
      } }, context);
    };
    await end();
    expect(await readFile(`${path}.previous`, "utf8")).toHaveLength(512 * 1024);
    const row = JSON.parse(await readFile(path, "utf8"));
    expect(row).toMatchObject({ sequence: 1, blocked: true, transport: "unknown" });
    expect(row).not.toHaveProperty("responseId");
    await rm(join(scratch, "diagnostics"), { recursive: true });
    await end();
    expect(extension.handlers.has("provider_stream_event")).toBe(false);
    expect(context.ui.notify).toHaveBeenLastCalledWith(expect.stringContaining("could not write"), "warning");
  });

  it("keeps worker controls out of child activations without taking the root registry", async () => {
    await loadPackage();
    const rootManager = Reflect.get(globalThis, managerKey);
    const child = await runInChildSessionContext(loadPackage);
    expect([...child.tools.keys()].sort()).toEqual(["ask_user", "resolve_question"]);
    expect(child.commands.has("agents")).toBe(false);
    expect(child.commands.has("compaction-recovery")).toBe(false);
    expect(child.toolRenderers).toHaveLength(1);
    expect(child.handlers.get("context_with_system")).toHaveLength(1);
    expect(child.handlers.has("message_update")).toBe(false);
    expect(child.handlers.has("session_before_compact")).toBe(false);
    expect(Reflect.get(globalThis, managerKey)).toBe(rootManager);
  });
});
