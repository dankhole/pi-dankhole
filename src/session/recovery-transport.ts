import { addAbortListener } from "node:events";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { isCodexModel } from "./recovery-policy.js";
import { bestEffort } from "./stall-timing.js";

type Stream = ModelRuntime["streamSimple"];
type Request = {
  sessionId: string;
  signal: AbortSignal;
  modelId: string;
  onSwitch: () => void;
};

type Adapter = {
  stream: Stream;
  pending: Map<AbortSignal, Request & { release: () => void }>;
  restore: () => void;
};

// Pi 1.12's SDK calls modelRuntime.streamSimple after building the request
// options. A parent and multiple workers can share the same runtime instance.
const adapters = new WeakMap<object, Adapter>();

function install(runtime: object): Adapter | undefined {
  const own = Object.getOwnPropertyDescriptor(runtime, "streamSimple");
  const current = adapters.get(runtime);
  if (current) return own?.writable && own.value === current.stream ? current : undefined;

  // Shadow a native class method, or temporarily replace a writable instance
  // method. Don't invoke accessors, bypass read-only properties or edit a class.
  if (Object.getOwnPropertyDescriptor(runtime, "constructor")?.value?.prototype === runtime) return;
  let method = own;
  for (let proto = Object.getPrototypeOf(runtime); !method && proto; proto = Object.getPrototypeOf(proto)) {
    method = Object.getOwnPropertyDescriptor(proto, "streamSimple");
  }
  if (!method?.writable || typeof method.value !== "function") return;
  const original: Stream = method.value;
  const pending: Adapter["pending"] = new Map();

  function stream(this: unknown, ...args: Parameters<Stream>) {
    if (this === runtime && pending.size) {
      // Never catch or replay the actual call. Even a failing observer must
      // leave the SDK's stream, synchronous errors and request count intact.
      bestEffort(() => {
        const [model, , options] = args;
        if (!options?.signal) return;
        const request = pending.get(options.signal);
        if (!request || options.sessionId !== request.sessionId) return;
        // A separate registry call can share the signal, session and public
        // provider hooks. Pi 1.12 also forwards its agent-loop callbacks, not
        // public registry options. Fail closed if the host stops doing so.
        if (!("getSteeringMessages" in options) || typeof options.getSteeringMessages !== "function"
          || !("convertToLlm" in options) || typeof options.convertToLlm !== "function"
          || !("prepareRequest" in options) || typeof options.prepareRequest !== "function") return;

        // Only the first request of this run can be the scheduled retry. If
        // routing changed or SSE was already selected, don't fall through to
        // a later tool turn that happens to reuse the same signal.
        request.release();
        if (request.signal.aborted || !isCodexModel(model) || model.id !== request.modelId) return;
        const transport = options.transport;
        if (transport !== undefined && transport !== "auto" && transport !== "websocket" &&
          transport !== "websocket-cached") return;
        args[2] = { ...options, transport: "sse" };
        request.onSwitch();
      });
    }
    return original.apply(this, args);
  }

  const adapter: Adapter = {
    stream,
    pending,
    restore() {
      adapters.delete(runtime);
      // A later wrapper may still delegate to us. Leave it in place, with
      // this now-empty adapter acting as a transparent pass-through.
      if (Object.getOwnPropertyDescriptor(runtime, "streamSimple")?.value !== stream) return;
      if (own) Object.defineProperty(runtime, "streamSimple", own);
      else Reflect.deleteProperty(runtime, "streamSimple");
    },
  };
  Object.defineProperty(runtime, "streamSimple", {
    ...(own ?? { configurable: true, writable: true }), value: stream,
  });
  if (Object.getOwnPropertyDescriptor(runtime, "streamSimple")?.value !== stream) return;
  adapters.set(runtime, adapter);
  return adapter;
}

/** Arm one already-scheduled retry. The caller releases on run/session end. */
export function armRecoveryTransport(runtime: unknown, request: Request): (() => void) | undefined {
  if (!runtime || typeof runtime !== "object" || !request.sessionId || !request.modelId ||
    !request.signal || request.signal.aborted) return;
  const adapter = bestEffort(() => install(runtime));
  if (!adapter || adapter.pending.has(request.signal)) return;

  const { signal } = request;
  let listener: ReturnType<typeof addAbortListener> | undefined;
  const release = () => {
    if (adapter.pending.get(signal)?.release !== release) return;
    adapter.pending.delete(signal);
    bestEffort(() => listener?.[Symbol.dispose]());
    if (!adapter.pending.size) bestEffort(adapter.restore);
  };
  adapter.pending.set(signal, { ...request, release });
  listener = bestEffort(() => addAbortListener(signal, release));
  if (!listener || signal.aborted) {
    release();
    return;
  }
  return release;
}
