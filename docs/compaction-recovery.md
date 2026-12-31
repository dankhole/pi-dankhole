# Codex request recovery

If you see `WebSocket idle timeout` during compaction, start with **Codex compaction retry recovery**. If a chat or worker loses its connection, use **Codex chat retry recovery**. Both are experimental and **off by default**. They affect future attempts only. They cannot restart a request that has already ended.

## Set a persistent default

1. In an existing session, wait for workers to finish before `/reload` to pick up a new version of the extension.
2. Open `/dankhole` when idle. Toggle either recovery option and, if needed, **Recovery diagnostics**. Esc saves and closes the menu and normally reloads the idle session.
3. Continue working normally. Nothing is sent by enabling a switch. To undo it, turn that switch off in `/dankhole`.

The three [settings](interface.md#optional-codex-recovery) live in `~/.pi/agent/compact-tools.json` (or your configured Pi agent directory). They are not project settings. Main sessions read them at startup and reload, workers at launch and resume. `/compaction-recovery on` or `off` overrides only compaction in the current session. `/compaction-recovery status` (or no argument) shows the saved default, override, effective setting and diagnostic state. `/compaction-recovery reset`, session replacement or reload clears the override. These commands do not save preferences or enable logging.

## What happens on failure

Only a physical `openai-codex` / `openai-codex-responses` selection is eligible. Pi owns retries, timeouts, backoff, queues and provider limits. If retries are off or exhausted, Dankhole adds none. A [stall warning](model-stall-warning-plan.md) is informational; it does not start recovery. A request block, authentication problem, exhausted quota or cancellation is not a reason to switch. Pi can still retry errors independently.

**Main chat and workers.** After a recognized network or stream error (for example a WebSocket idle timeout, transient socket close or connection reset), Dankhole requests HTTP streaming (SSE) for the matching retry Pi already scheduled. Each later attempt is checked separately. A new prompt, a tool follow-up or a restarted worker is not a recovery action. Pi can run tools requested by a successful response as usual. Dankhole never replays a prompt, shell command or tool call.

- Main chat keeps Pi’s retry countdown. Dankhole reports when it requests SSE and how that assistant attempt ended. Esc cancels, including during backoff.
- Worker activity shows the wait, retry and outcome. Use the usual worker stop controls. A completed HTTP retry is not necessarily a completed task. Worker compaction and [delivery of completed results](workers/README.md#completion-recovery) are separate.
- Pi 1.12 can already remember WebSocket failures for a session, even after streaming starts. Requesting SSE does not prove that the previous request used WebSocket, that the next request would otherwise have used it, or that future requests will return to WebSocket. Dankhole does not clear Pi’s fallback state.

**Main-session compaction.** Manual, threshold and context-overflow compaction use Pi’s configured transport first (normally `auto`). Compaction disables cache retention, so it cannot rely on chat’s remembered fallback. After an exact `WebSocket idle timeout after <N>ms`, the remaining scheduled retries for that summary request SSE. A split-turn prefix starts with its own transport and budget. Watch the retry countdown; Esc cancels the operation. This does not shorten the initial idle timeout. Both transports can fail.

On summary failure, check the extension’s error notice: Pi may display **Compaction cancelled** because cancellation prevents a second native retry round. No empty or partial checkpoint is substituted. Existing history can trigger a later automatic compaction. Pi retains control of overflow continuation and queued inputs; check the queue before submitting more input. Branch summaries are unchanged.

## Optional local diagnostics

**Recovery diagnostics** is separate from `/provider-trace`. It does nothing on its own. Files under the agent directory rotate at about 512 KiB with one `.previous` backup each. Logging is best effort; turning it off does not delete existing files. Group records by the random `operation` ID, not by adjacency. Neither log contains prompts, summaries, file lists, raw errors, session IDs, provider payloads, headers or credentials.

- `diagnostics/codex-recovery.jsonl`: timestamp, scope (`chat` or `worker`), requested switch, outcome or unsupported-host indication, and elapsed milliseconds. This is not a trace of every native request.
- `diagnostics/codex-compaction.jsonl`: `start` records the reason, counts and retry limit. Each `attempt` records the stage, attempt number, input length, requested transport, fallback flag, observed HTTP status if available, timings and outcome. Timings are milliseconds from that attempt’s start. `firstEventMs` without `firstTextMs` means an event arrived but no nonempty text delta was observed. `end` records elapsed time, outcome and, on success, summary length. `generated` means the hook returned a summary to Pi, **not** that persistence was confirmed.

## Pi 1.12 host limits

Chat uses a temporary, one-request adapter on the SDK runtime because extension events cannot set transport. It matches the session, active signal, physical model and agent-loop callbacks. Main extensions cannot subscribe to the SDK’s retry events directly, so the hook checks the failed entry’s new omission from context and skips ambiguous queues or intervening edits. A host change can leave retries native. Workers observe the SDK retry events directly. See the [implementation and review notes](recovery-implementation.md).

For compaction, Dankhole calls Pi’s exported `compact()` with the original preparation, instructions and thinking level. Pi owns prompts, usage and checkpoint writes. Registry streaming resolves credentials and configured headers but does **not** run other extensions’ `before_provider_headers` hooks. **Do not enable compaction recovery if you require such a hook or already use a custom compactor.** Pi can run multiple `session_before_compact` handlers and a later result can replace an earlier one.

Pi marks extension checkpoints `fromHook` and skips their file lists when preparing the next compaction. While installed, Dankhole restores only its own marked file lists into the next preparation, even after recovery is switched off. This requires no model call and does not edit the old checkpoint.
