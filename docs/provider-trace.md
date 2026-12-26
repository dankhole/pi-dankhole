# Investigating Codex request blocks in Pi

Use this when Pi reports `Request blocked` on OpenAI Codex. It observes the regular request pipeline; it doesn't change, retry, or send requests. It is independent of Quarterdeck.

1. In an open Pi chat running this package, wait for active workers to finish, then run `/reload` to pick up the new command.
2. Tracing starts **off**. Click or run `/provider-trace` in the affected chat **before** sending your next normal request to turn it on, or use `/provider-trace on`. Capture a failure and, if possible, a nearby success. For a comparison in another chat, opt in there too.
3. Click or run `/provider-trace` again to turn it off, or use `/provider-trace off`. `/provider-trace status` checks without toggling. Switching chats, reloading, or restarting turns capture off; re-enable if needed.

Pi writes one JSON line per finalized Codex assistant response to `~/.pi/agent/diagnostics/codex-provider.jsonl` (under the active Pi agent directory), with one rotated backup named `codex-provider.jsonl.previous`. Each is limited to about 512 KiB; concurrent captures can briefly overshoot at rotation. The command shows the resolved path. On a write failure the trace turns itself off and notifies you. Turning it off doesn't delete either file; remove both after diagnosis if you don't need them.

## What to check

- **`streamTerminal`, `streamError.code`, `streamError.type`:** Parsed provider events are observed before Pi reformats them. `response.failed` or `error` with a structured code is a stronger clue than the saved `blocked` flag. The flag only means Pi or the provider used the phrase “Request blocked”; it does not identify the cause. A successful response can still include a structured error from a preceding internal retry.
- **`httpCount`, `firstHttpStatus`, `lastHttpStatus`, `transport`:** An HTTP hook was seen for `http`. An HTTP 200 can still be followed by a rejection inside the stream. `likely-websocket` means a Codex stream event was seen but no HTTP response hook fired. `unknown` is inconclusive, including connection failures before either hook runs. The hooks don't expose HTTP error bodies or failed WebSocket handshakes.
- **`request`, `elapsedMs`, `firstStreamMs`, token counters:** Compare a blocked request with a successful request on the same model. `jsonBytes` and the input/tool counts are from Pi's provider-payload hook, not from the network. Pi may compress the body, send only a continuation over WebSocket, or run another payload hook afterward. A request that fails before payload construction may not have these fields. Zero recorded tokens doesn't tell us how far the backend processed a request.
- **`at`, `responseId`, `httpRequestId`:** Useful for correlating with provider support. `capture` is a fresh random label per opt-in, not the real Pi session ID. The file is local; review it before sharing and share only the relevant rows. It contains no prompts, source, tool definitions or arguments, arbitrary headers, account IDs, or full error messages.

A response that never reaches Pi's assistant `message_end` won't produce a row. This is intended for the ordinary agent conversation, not as a complete network trace or a log of every retry, background request, or compaction.
