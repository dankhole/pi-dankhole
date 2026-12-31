import { getEventListeners } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { armRecoveryTransport } from "../../src/session/recovery-transport.js";

// The policy's diagnostics helper imports the full host; these unit fixtures
// only need its physical-model predicate, not a session or an agent directory.
vi.mock("@earendil-works/pi-coding-agent", () => ({ getAgentDir: vi.fn() }));

const model = { provider: "openai-codex", api: "openai-codex-responses", id: "test-model" };
const context = { messages: [] };

function run(sessionId = "parent") {
  const controller = new AbortController();
  const options = { sessionId, signal: controller.signal, transport: "auto", getSteeringMessages: vi.fn(), convertToLlm: vi.fn(), prepareRequest: vi.fn() };
  const request = { sessionId, signal: controller.signal, modelId: model.id, onSwitch: vi.fn() };
  return { controller, options, request };
}

function fixture() {
  const result = {};
  const original = vi.fn(function (this: unknown, ..._args: unknown[]) { return result; });
  class Runtime {
    streamSimple(...args: unknown[]) { return original.apply(this, args); }
  }
  return { Runtime, runtime: new Runtime(), original, result };
}

describe("one-shot Pi runtime recovery transport", () => {
  it.each(["auto", "websocket", "websocket-cached", undefined])(
    "switches %s on the instance only and preserves the SDK call and return value",
    (transport) => {
      const { runtime, Runtime, original, result } = fixture();
      const { request, options } = run();
      const native = runtime.streamSimple;
      const hooks = {
        transformHeaders: vi.fn(), onPayload: vi.fn(), onResponse: vi.fn(), onProviderStreamEvent: vi.fn(),
        identity: {}, headers: { custom: "test" }, env: {}, signal: request.signal,
      };
      const input = Object.freeze({ ...options, transport, ...hooks, apiKey: "fixture", maxRetries: 1, timeoutMs: 50 });
      const release = armRecoveryTransport(runtime, request);
      expect(release).toBeTypeOf("function");
      expect(runtime.streamSimple).not.toBe(native);
      expect(Runtime.prototype.streamSimple).toBe(native);
      expect(new Runtime().streamSimple).toBe(native);
      expect(original).not.toHaveBeenCalled();
      expect(runtime.streamSimple(model, context, input, "extra")).toBe(result);
      expect(original).toHaveBeenCalledTimes(1);
      expect(original.mock.contexts[0]).toBe(runtime);
      const args = original.mock.calls[0];
      expect(args[0]).toBe(model);
      expect(args[1]).toBe(context);
      expect(args[2]).toEqual({ ...input, transport: "sse" });
      for (const [key, value] of Object.entries(hooks)) expect(Reflect.get(args[2] as object, key)).toBe(value);
      expect(args[3]).toBe("extra");
      expect(input.transport).toBe(transport);
      expect(request.onSwitch).toHaveBeenCalledOnce();
      expect(getEventListeners(request.signal, "abort")).toHaveLength(0);
      expect(Object.hasOwn(runtime, "streamSimple")).toBe(false);
      runtime.streamSimple(model, context, input);
      expect(original.mock.calls[1][2]).toBe(input);
      expect(request.onSwitch).toHaveBeenCalledOnce();
      release?.();
      expect(runtime.streamSimple).toBe(native);
    },
  );

  it("ignores other sessions, different run signals, missing options and borrowed calls", () => {
    const { runtime, original } = fixture();
    const { request, options } = run();
    armRecoveryTransport(runtime, request);
    const otherSession = { ...options, sessionId: "summary" };
    const otherRun = run().options;
    const receiver = {};
    runtime.streamSimple(model, context, otherSession);
    runtime.streamSimple(model, context, otherRun);
    runtime.streamSimple(model, context);
    runtime.streamSimple.call(receiver, model, context, options);
    expect(original.mock.calls[0][2]).toBe(otherSession);
    expect(original.mock.calls[1][2]).toBe(otherRun);
    expect(original.mock.calls[2]).toHaveLength(2);
    expect(original.mock.contexts[3]).toBe(receiver);
    expect(original.mock.calls[3][2]).toBe(options);
    expect(request.onSwitch).not.toHaveBeenCalled();
    const extensionCall = { ...options, prepareRequest: undefined, transformHeaders: vi.fn(), onPayload: vi.fn() };
    runtime.streamSimple(model, context, extensionCall);
    expect(original.mock.calls[4][2]).toBe(extensionCall);
    runtime.streamSimple(model, context, options);
    expect(original.mock.calls[5][2]).toEqual({ ...options, transport: "sse" });
  });

  it.each([
    ["provider", { ...model, provider: "other" }, "auto"],
    ["API", { ...model, api: "openai-responses" }, "auto"],
    ["virtual selection", { ...model, api: "pi-virtual" }, "auto"],
    ["model", { ...model, id: "other" }, "auto"],
    ["already SSE", model, "sse"],
    ["unknown transport", model, "future"],
  ] as const)("leaves a mismatched retry (%s) and later tool turns native", (_reason, selected, transport) => {
    const { runtime, original } = fixture();
    const { request, options } = run();
    const first = { ...options, transport };
    const native = runtime.streamSimple;
    armRecoveryTransport(runtime, request);
    runtime.streamSimple(selected, context, first);
    expect(runtime.streamSimple).toBe(native);
    runtime.streamSimple(model, context, options);
    expect(original.mock.calls[0][2]).toBe(first);
    expect(original.mock.calls[1][2]).toBe(options);
    expect(request.onSwitch).not.toHaveBeenCalled();
  });

  it.each([true, false])("isolates concurrent runs and releases in either order (oldest first: %s)", (oldestFirst) => {
    const { runtime, original } = fixture();
    const native = runtime.streamSimple;
    const first = run();
    const second = run("worker");
    const third = run("worker");
    const releaseFirst = armRecoveryTransport(runtime, first.request);
    const adapter = runtime.streamSimple;
    const releaseSecond = armRecoveryTransport(runtime, second.request);
    armRecoveryTransport(runtime, third.request);
    expect(runtime.streamSimple).toBe(adapter);
    expect(armRecoveryTransport(runtime, first.request)).toBeUndefined();
    const [cancelled, active] = oldestFirst ? [first, second] : [second, first];
    const cancel = oldestFirst ? releaseFirst : releaseSecond;
    cancel?.();
    cancel?.();
    expect(getEventListeners(cancelled.request.signal, "abort")).toHaveLength(0);
    runtime.streamSimple(model, context, cancelled.options);
    runtime.streamSimple(model, context, third.options);
    expect(runtime.streamSimple).toBe(adapter);
    runtime.streamSimple(model, context, active.options);
    expect(original.mock.calls[0][2]).toBe(cancelled.options);
    expect(original.mock.calls[1][2]).toEqual({ ...third.options, transport: "sse" });
    expect(original.mock.calls[2][2]).toEqual({ ...active.options, transport: "sse" });
    expect(cancelled.request.onSwitch).not.toHaveBeenCalled();
    expect(active.request.onSwitch).toHaveBeenCalledOnce();
    expect(third.request.onSwitch).toHaveBeenCalledOnce();
    expect(runtime.streamSimple).toBe(native);
  });

  it("releases promptly on abort even when another listener stops propagation", () => {
    const { runtime, original } = fixture();
    const { controller, request, options } = run();
    const native = runtime.streamSimple;
    request.signal.addEventListener("abort", (event) => event.stopImmediatePropagation(), { once: true });
    const release = armRecoveryTransport(runtime, request);
    expect(release).toBeTypeOf("function");
    controller.abort();
    expect(runtime.streamSimple).toBe(native);
    expect(getEventListeners(request.signal, "abort")).toHaveLength(0);
    expect(armRecoveryTransport(runtime, request)).toBeUndefined();
    release?.();
    runtime.streamSimple(model, context, options);
    expect(original.mock.calls[0][2]).toBe(options);
    expect(request.onSwitch).not.toHaveBeenCalled();
  });

  it("restores an own method before notification and never retries a synchronous throw", () => {
    const { request, options } = run();
    const failure = new Error("native failure");
    const original = vi.fn(() => { throw failure; });
    const runtime = Object.defineProperty({ streamSimple: original }, "streamSimple", { configurable: false });
    const before = Object.getOwnPropertyDescriptor(runtime, "streamSimple");
    let restored = false;
    request.onSwitch.mockImplementation(() => {
      restored = runtime.streamSimple === original;
      throw new Error("notification failed");
    });
    armRecoveryTransport(runtime, request);
    expect(() => Reflect.apply(runtime.streamSimple, runtime, [model, context, options])).toThrow(failure);
    expect(restored).toBe(true);
    expect(original).toHaveBeenCalledExactlyOnceWith(model, context, { ...options, transport: "sse" });
    expect(Object.getOwnPropertyDescriptor(runtime, "streamSimple")).toEqual(before);
  });

  it("doesn't overwrite a later wrapper or let captured adapters affect future runs", () => {
    const { runtime, original } = fixture();
    const { request, options } = run();
    const release = armRecoveryTransport(runtime, request);
    const captured = runtime.streamSimple;
    const later = vi.fn((...args: unknown[]) => captured.apply(runtime, args));
    runtime.streamSimple = later;
    release?.();
    expect(runtime.streamSimple).toBe(later);
    runtime.streamSimple(model, context, options);
    expect(original.mock.calls[0][2]).toBe(options);
    expect(request.onSwitch).not.toHaveBeenCalled();
    const next = run();
    armRecoveryTransport(runtime, next.request);
    release?.();
    runtime.streamSimple(model, context, next.options);
    expect(next.request.onSwitch).toHaveBeenCalledOnce();
    expect(original.mock.calls[1][2]).toEqual({ ...next.options, transport: "sse" });
    expect(later).toHaveBeenCalledTimes(2);
    expect(runtime.streamSimple).toBe(later);
  });

  it("fails closed on unsupported runtimes without attaching abort listeners", () => {
    const { Runtime, runtime } = fixture();
    const { request } = run();
    const native = runtime.streamSimple;
    const readonly = Object.defineProperty({}, "streamSimple", { value: native, configurable: true });
    const getter = vi.fn(() => native);
    const accessor = Object.defineProperty({}, "streamSimple", { get: getter });
    for (const candidate of [
      null, undefined, false, {}, { streamSimple: 1 }, Runtime.prototype, Object.preventExtensions(runtime),
      readonly, Object.create(readonly), accessor, Object.create(accessor),
      new Proxy(runtime, { getOwnPropertyDescriptor() { throw new Error("disposed"); } }),
      new Proxy(new Runtime(), { defineProperty: () => true }),
    ]) expect(armRecoveryTransport(candidate, request)).toBeUndefined();
    expect(getter).not.toHaveBeenCalled();
    expect(Runtime.prototype.streamSimple).toBe(native);
    expect(getEventListeners(request.signal, "abort")).toHaveLength(0);
  });
});
