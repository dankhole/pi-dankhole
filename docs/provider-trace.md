# Investigating Codex request blocks in Pi

Use this when Pi reports `Request blocked` on OpenAI Codex. It observes the regular request pipeline; it doesn't change, retry, or send requests. It is independent of Quarterdeck.

1. In an open Pi chat running this package, wait for active workers to finish, then run `/reload` to pick up the new command.
2. Tracing starts **off**. Click or run `/provider-trace` in the affected chat **before** sending your next normal request to turn it on, or use `/provider-trace on`. Capture a failure and, if possible, a nearby success. For a comparison in another chat, opt in there too.
3. Click or run `/provider-trace` again to turn it off, or use `/provider-trace off`. `/provider-trace status` checks without toggling. Switching chats, reloading, or restarting turns capture off; re-enable if needed.

Pi writes one JSON line per finalized Codex assistant response to `~/.pi/agent/diagnostics/codex-provider.jsonl` (under the active Pi agent directory), with one rotated backup named `codex-provider.jsonl.previous`. Each is limited to about 512 KiB; concurrent captures can briefly overshoot at rotation. The command shows the resolved path. On a write failure the trace turns itself off and notifies you. Turning it off doesn't delete either file; remove both after diagnosis if you don't need them.

## What to check

- **`streamTerminal`, `streamError.code`, `streamError.type`:** Parsed provider events are observed before Pi reformats them. `response.failed` or `error` with a structured code is a stronger clue than the saved `blocked` flag. The flag only means Pi or the provider used the phrase “Request blocked”; it does not identify the cause. A successful response can still include a structured error from a preceding internal retry. `finalBlocked` is narrower: the finalized main response had the exact `Codex error: Request blocked.` error that the worker delivery guard counts.
- **`httpCount`, `firstHttpStatus`, `lastHttpStatus`, `transport`:** An HTTP hook was seen for `http`. An HTTP 200 can still be followed by a rejection inside the stream. `likely-websocket` means a Codex stream event was seen but no HTTP response hook fired. `unknown` is inconclusive, including connection failures before either hook runs. The hooks don't expose HTTP error bodies or failed WebSocket handshakes.
- **`request`, `elapsedMs`, `firstStreamMs`, token counters:** Compare a blocked request with a successful request on the same model. `jsonBytes` and the input/tool counts are from Pi's provider-payload hook, not from the network. Pi may compress the body, send only a continuation over WebSocket, or run another payload hook afterward. A request that fails before payload construction may not have these fields. Zero recorded tokens doesn't tell us how far the backend processed a request.
- **`worker`:** `launches` counts `Agent` calls (including resumes) in Pi's visible context, not successful starts. `notifications` counts custom completion messages, not workers; a batch can be one message. `trigger` describes the last relevant input (`user`, `tool`, `notification`, `other` or `unknown`), not necessarily the reason for the request. `startedByNotification` distinguishes a run started by a completion while idle from an ordinary run when Pi reports the start. It applies to the first request only. In-run steering can add a notification without starting a run. Compaction can remove older evidence; missing counts are not zeros.
- **`websocket`:** `connection` (`new`/`reused`) and `context` (`full`/`delta`) are independent. A reused socket can send full history. The extension compares Pi's optional SDK counters only when a single request can be attributed. A bundled Pi host can use a different stats store; absent or ambiguous counters, retries and HTTP fallback can leave these fields `unknown`. `previousResponseIdPresent`, when available, records whether the provider's creation event included a previous response ID, not the ID itself or proof of the bytes sent.
- **`at`, `responseId`, `httpRequestId`:** Useful for correlating with provider support. `capture` is a fresh random label per opt-in, not the real Pi session ID. The file is local; review it before sharing and share only the relevant rows. It contains no prompts, source, tool definitions or arguments, arbitrary headers, account IDs, or full error messages.

A response that never reaches Pi's assistant `message_end` won't produce a row. This is intended for the ordinary agent conversation, not as a complete network trace or a log of every retry, background request, or compaction.

## Compare captures offline

From the package root, pass one or more trace paths explicitly (omit the backup if it doesn't exist). For example, in Git Bash:

```sh
node scripts/compare-provider-traces.mjs ~/.pi/agent/diagnostics/codex-provider.jsonl ~/.pi/agent/diagnostics/codex-provider.jsonl.previous
```

The command reads only the named files, makes no requests, and **pools all supplied captures**. To compare two workloads, run it separately on each workload's files. It skips malformed or unsupported rows and counts a capture/sequence pair once. The main table counts `finalBlocked` errors. A separate legacy table estimates blocks from errors with `blocked: true` on any attempt, which can overcount if the final error was different. Missing metadata appears as `unknown`. `After block` requires consecutive sequence numbers within one capture and table, even across rotated files.

`Worker context: present` means at least one launch or completion message is visible. `absent` means both counts are zero, not proof that workers were never active. `Worker-started run: yes` is narrower: only the first request of a run started by a worker notification. The groups overlap and the denominator includes all observed turns, including cancellations. Compare similar tasks and models in separate captures where possible. Workload, history length, and model changes can all affect rates; a difference alone doesn't establish the cause of a block.

For an offline control, `PI_E2E_LIVE=0 npm run test:workers -- tests/package/blocked-delivery-host.test.ts` drives the same two synthetic errors through the Pi parent session with and without worker completions. This tests delivery and observation, not whether a provider would reject a real prompt.
