# Pi Dankhole — plain workers

The worker module migrated from the local plain-worker fork of `@tintinweb/pi-subagents`. Start a worker with a task and optional launch configuration. Its short goal is its visible label; its ID identifies the conversation.

**Removed:** scripted workflows, scheduling, agent profiles, agent mentions, nested delegation, synthetic structured output and grouped joins. See [migration guidance](migration.md) for existing installations. This fork deliberately does not preserve their APIs.

## Running locally

Development and compatibility checks target Pi **1.12.0** using repository-local development dependencies; requires Node.js 22.19 or newer. Installing these dependencies does not update the Pi executable on your PATH. The combined package is configured globally. The worker-only command below is for an isolated Pi configuration without the combined package or old standalone extensions—never load both registrations together.

```sh
pi -e ./src/workers/index.ts
```

Run from the package root. This loads only the worker registrar; `pi -e ./src/index.ts` loads the combined package.

Pi loads the source entrypoint. Editing this checkout does not change a separately installed npm copy or already-running sessions.

## Workers

```js
Agent({
  description: "Audit authentication",
  prompt: "Inspect authentication without changing files. Return concrete findings with supporting evidence.",
  thinking: "high",
  instructions: "Keep the report concise.",
})
```

In interactive Pi (the TUI), launches and resumes run in the background and return an ID, even if the call requests foreground execution or `backgroundByDefault` is off. Worktree preparation also runs in the background. The main agent can take your messages while a worker is preparing or running. Outside the TUI, `run_in_background: false` still requests inline output.

Workers inherit parent system rules. `instructions` supplements those rules; it does not replace them. Conversation history is separate and is included only with `inherit_context: true`.

Descriptions need not be unique. There are no types, profile names, aliases, `(twin)` labels or `@agent` commands. Normal Pi file attachments and autocomplete are unchanged.

### `Agent`

| Parameter | Purpose |
|---|---|
| `prompt` | Task or continuation message; required |
| `description` | Short visible goal; required for a new worker, optional for resume |
| `model` | Configured model ID or resolvable model name; omitted inherits the parent. Exact IDs win; fuzzy matches prefer Pi's lower model rank. |
| `thinking` | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`; Pi clamps unsupported levels |
| `instructions` | Additional system instructions |
| `tools` | Built-in names and `ext:extension[/tool]` selectors; omitted means all built-ins, `[]` means no built-ins |
| `disallowed_tools` | Tool-name denylist |
| `extensions` | `true` to inherit, `false` for none, or a list of extension names/paths |
| `exclude_extensions` | Extension-name denylist; exclusion wins |
| `mcp_startup` | `"inherit"` (default), or `"skip-unreachable"` to omit built-in MCP startup when an explicit `ext:` tool allowlist excludes its owner |
| `skills` | `true` to inherit, `false` for none, or named skills to preload |
| `isolated` | Disable extensions and skills; not a filesystem sandbox |
| `inherit_context` | Include the parent conversation; default false |
| `max_turns` | Turn ceiling; `0` means unlimited |
| `run_in_background` | Outside the TUI only: background or blocking execution |
| `persist_session` | Override child-session persistence |
| `session_dir` | Optional directory for persisted sessions |
| `output_transcript` | Override temporary `.output` transcript writing |
| `memory` | Explicit `{scope: "project" | "local" | "user", key: "namespace"}` |
| `isolation` | `"off"` or `"worktree"`; omitted from the schema when worktrees are disabled |
| `resume` | Existing worker ID to continue |

Resume reuses the worker's configuration and conversation. Only `prompt`, optional `description`, `run_in_background` and `max_turns` may accompany `resume`; other launch overrides are refused. Start a new worker to change its model, tools or instructions. A resumed run gets a fresh turn budget.

### Results and steering

```js
get_subagent_result({ agent_id: id })
steer_subagent({ agent_id: id, message: "Also inspect password resets." })
stop_subagent({ agent_id: id })
Agent({ resume: id, prompt: "Investigate the first finding further." })
```

`get_subagent_result` accepts `verbose: true` for the conversation log. In the TUI it returns the current status or available result immediately, even with `wait: true`. Checking a running or queued worker does not consume its result; consuming a completed result suppresses a duplicate completion notification. Outside the TUI, `wait: true` still blocks, and cancelling the wait does not cancel its worker.

Main-agent input stays with the main agent. Use Enter to steer at Pi's next tool boundary; `Alt+Enter` remains a follow-up after the parent turn. To send a message to a worker instead, use `steer_subagent` or its conversation viewer. Worker steering received during startup is queued until the session is ready. See [host boundaries](../pi-host-boundaries.md#steering-during-worker-waits).

### Stopping workers

The main agent can call `stop_subagent({ agent_id: id })` for its managed running or queued children. It uses the same manager cancellation path as viewer stop and the in-process RPC stop operation. Unknown IDs (including goal labels and workers in another process) and workers no longer running or queued produce tool errors. Workers do not receive this tool, including through extension selectors, late registration or codemode-mediated calls.

Queued work is removed immediately and that run never starts. Running work receives an abort signal, and the tool returns without waiting for the provider or current tool to return. **The manager's `stopped` status records cancellation, not proof that execution has settled.** A provider, tool or hook that ignores cancellation can keep running and hold its concurrency slot. This is not a force-kill or session deletion; do not resume until the old execution has settled.

Stopping does not consume results or discard transcripts, usage, launch scope or resumable conversations. Running workers finish through the existing lifecycle and completion outbox once they settle; queued stops retain the existing behavior of no completion notification. Use `get_subagent_result` for available output, which can be partial or empty before settlement. Resume, when a session is available and execution has settled, keeps the original configuration.

The tool is registered when this extension loads. For an existing Pi session, finish or stop active workers before `/reload`, or start a new session. Editing this checkout does not hot-add a tool to an already-running parent.

Stopped, failed and turn-limited work is distinguished from normal completion; available partial output remains accessible. At a configured turn limit the worker is asked to wrap up, then aborted if it exceeds its grace budget.

## UI

- **Completion cards:** each finished run gets a subtly shaded, padded card headed **Subagent completed — task goal** (or its failed/stopped/turn-limit outcome), with **cost · duration · model · thinking** in one right-aligned group (cost remains optional). Narrow terminals wrap that group below the title, still right-aligned. Up to two wrapped lines from the final reply follow. Model/thinking are shown independently of the widget's `showModel` setting; missing metadata is labeled **not recorded**, including on older saved notifications. Transcript paths and tool-use counts are not displayed. Existing cards follow the live `showCost` setting on their next render; the captured notification text sent to the model is unchanged. Expand for a longer preview or use the conversation viewer/result tool for the full result. New workers are asked to open their final reply with 1–2 short outcome/verification sentences, including unresolved limitations, then supporting details. Task-specific output formats take precedence. The card still displays a bounded excerpt rather than generating a second summary: no extra model call is made, and notification content and transcript recording are unchanged.
- **Above-editor widget:** live worker goals, activity, model and thinking level (shown by default), turns, token/context usage, optional cost and elapsed time. No tool-use counters. Each worker keeps its live activity line with compact indentation.
- **FleetView:** navigable `main` and worker list below the editor. At an empty prompt use `↓` or `←` to enter, arrows to select, and Enter to inspect.
- **Conversation viewer:** live transcript with scrolling, Markdown controls, steering and stopping. Enter opens the steering composer; `x` twice stops the worker. Escape returns to the parent without stopping it. Detailed metrics remain available here.
- **`/agents`:** worker conversations and settings. No profile creation, type management, scheduler or workflow menus.
- **`/agents recover`:** inspect captured terminal results and deliberately recover pending or uncertain notifications; see [completion recovery](#completion-recovery).
- **`/agents diagnostics`:** read-only completion-wait and animation observations. Pending count/age, public parent idle/queued/signal state and the last observed lifecycle help distinguish extension activity from a host spinner. The host's internal busy cause remains unknown. An event-driven pending status appears immediately, with a compaction-specific Escape hint in the TUI. Ordinary active parent work does not produce a warning just because a completion waits 30 seconds. Brief, rate-limited warnings are reserved for unconfirmed delivery, a quiet public-idle delay or an expired summary-idle observation; detailed state remains available through this command. Warnings never force delivery, cancellation or a model call; consumption, delivery and shutdown clear pending state.

After compaction, successful tree navigation, or an observed summary-operation abort signal, pending completions get an immediate public-idle check, then checks every 500 ms for at most 30 seconds. Empty queues stop timers but retain the original deadline for late arrivals; input, preparation, run starts, shutdown or replacement invalidate it. Every delivery still requires public idle and rejects an active run/signal. Hooks exceeding this finite observation window can leave results pending until another safe boundary. Expiry retains results and diagnostics and never forces the parent idle.

Summary cancellation is not settlement. Missing tree error/finalizer events and hooks that ignore cancellation remain host limits. `/agents recover check` requests an immediate guarded check without forcing delivery. An aborted parent settlement holds automatic delivery rather than starting another turn; later normal boundaries or deliberate recovery can release queued work.

Worker usage displays round elapsed time to the nearest whole minute (`0m` below 30 seconds, `1m` at 30 seconds, `2m` at 90 seconds), counting up while running. Estimated costs round to the nearest whole dollar with the `~$` marker (`~$0` for positive costs below $0.50, `~$1` at $0.50). Exact zero/unpriced costs remain hidden. These display rules apply across the widget, FleetView, conversation viewer, completion cards and tool summaries; raw usage, costs and timestamps retain their precision.

Fullscreen viewers retain mouse-wheel scrolling, scrollbar interaction and jump-to-latest controls. Regular-mode viewers retain the centered overlay. Finished workers remain briefly visible; a viewer already open on a finishing worker stays open.

**Section colors** remain opt-in through `sectionColors` or `/agents → Settings`. The goal uses primary text, the model uses the syntax-variable color, and thinking uses the medium-thinking color. Separators, metrics and activity stay dim; status and context warning/error colors are preserved. This does not enable model display by itself.

The viewer defaults to rendering assistant text as Markdown and tool results literally. `m` cycles raw, assistant-only and all-content Markdown; literal mode remains available for diffs and logs.

## Scope and environment

Tool selection and extension loading are independent. A built-in allowlist does not automatically disable extension tools. Any `ext:` selector changes extension tools to an explicit allowlist; exclusions and tool denylists still win. Late-registered extension tools are subject to the same call-time scope checks, including Codemode calls resolved through alternate spellings. Tool scope controls execution, not discovery: Pi's `codemode` prompt section and `api()` can still describe excluded tools from loaded extensions. To keep those tools out of the registry, exclude the extension from loading.

**Codemode and MCP work in workers.** With the default extension loading, `tools: ["read", "bash"]` limits core tools but leaves Codemode and configured MCP tools available. Do not put bare `codemode` in `tools`. To restrict extension tools too, use their full owner names: for example, `tools: ["read", "ext:builtin:codemode", "ext:builtin:mcp/mcp__server__lookup"]` admits Codemode and just that MCP tool. Use `ext:builtin:mcp` to admit all tools owned by Pi's MCP extension. `ext:codemode` and `ext:mcp` do not select Pi's built-in extensions. Workers start their own MCP connections and still honor extension exclusions and project trust.

A worker inherits the parent's project trust. Changing its working directory does not authorize loading that directory's project configuration. These controls are not an operating-system sandbox: a permitted shell can still run programs or write files.

Only the main agent launches and controls workers. Workers do not receive delegation tools; they report further work or coordination needs to the main agent. Background completions are delivered at safe turn boundaries without waiting for sibling workers or a group timeout. Already queued user messages (steering and follow-ups) go first. The completion stays saved and is delivered at the next eligible boundary after Pi's public queue clears.

Extensions can be a substantial part of worker startup: inherited extensions may start their own MCP clients. Select only the extensions a task needs when that matters. This fork makes no measured latency or memory-savings claim.

`mcp_startup: "skip-unreachable"` is an explicit optimization: if a worker's `ext:` tool allowlist excludes `builtin:mcp`, the runner omits that built-in before its factory runs. This also omits its resources and `/mcp` command. `tools: ["read"]` alone does **not** restrict extension tools and therefore does not skip MCP; admitting `ext:builtin:mcp` or one of its tools retains startup. Other extensions, including independent MCP clients, remain unchanged. The default `"inherit"` preserves current startup, and resume retains the original policy. Existing `exclude_extensions: ["builtin:mcp"]` explicitly disables that extension regardless of this policy. Servers are not shared between children or selectively loaded within an admitted MCP extension; see [host boundaries](../pi-host-boundaries.md).

### Persistence and memory

Persisted child sessions appear beneath their spawning session in Pi's `/resume`. Temporary `.output` transcripts are separate JSON-lines files under the OS temp directory and may disappear after reboot. Neither mechanism is a guarantee that an arbitrary worker ID can be reopened across process restarts.

Memory uses an explicit namespace, not the goal label. Existing memory files are not renamed or deleted. Workers without write capability receive read-only memory instructions; memory access respects tool denylists.

### Codex model request retries

**Codex chat retry recovery** in `/dankhole` applies to the main chat and to worker launches and resumes, including isolated workers. The runner reads the user preference at the start of each prompt, not from project settings. On an eligible native retry the widget, fleet and viewer can show the wait, HTTP streaming request and outcome. Stop the worker normally to cancel. These indicators do not add transcript entries or change tool scope, turn limits, usage accounting, resume or delivery. Pi may already be using HTTP. See the [recovery guide](../compaction-recovery.md).

This is separate from recovering **completed results** with `/agents recover`.

### Completion recovery

Two consecutive main-agent `Codex error: Request blocked.` responses pause automatic completion delivery for that session. Workers keep running. When a result is waiting, the TUI warns once and shows the hold; `/agents diagnostics` reports the guard state. This prevents another worker from immediately starting a third request. It doesn't change the provider, cancel requests Pi already accepted, or stop user input or Pi's own retries. One block alone leaves the usual recovery path open.

Use `/agents recover` and `/agents recover inspect <delivery-id>` to review pending results without sending anything. A successful main reply or tool-use turn releases the hold. For an intentional attempt while paused, use `/agents recover check` when idle or `/agents recover retry <delivery-id>` for just one result. These commands can start another model request; they don't override queued user input or permanently clear the guard. An unrelated error or cancellation is not proof of recovery. The guard is in memory, not a persistent preference; the normal restart rules below still apply.

New terminal worker results are captured as versioned, parent-session-owned custom entries before completion observers run. Each captured run has a distinct delivery ID, including resumes of the same worker. Send attempts and consumption/dismissal are recorded separately. A successful void `sendMessage()` return is **not** delivery confirmation: matching canonical notification entries supply transcript evidence, including coalesced results.

A throwing idle observation keeps the result pending. A throwing or otherwise unconfirmed send retains an uncertain result instead of dropping or automatically resending it. Synchronous append failures warn and keep in-memory results available; they do not prevent ordinary delivery. Diagnostics tolerate stale public getters and report unknown state rather than throw from a watchdog.

On reload/restart, the execution ledger is read across that parent session, including abandoned branches. Forks/clones do not adopt entries owned by another session. Delivered or consumed runs do not reappear merely because conversation history is rewound. Restoration shows a notice/status only: **no recovered result automatically starts a model turn**, even if it was never attempted.

Commands:

```text
/agents recover                         # list unresolved delivery IDs and states
/agents recover inspect <delivery-id>   # inspect one captured terminal result
/agents recover retry <delivery-id>     # deliberately requeue; safe boundaries still apply
/agents recover consume <worker-id>     # mark captured runs consumed, without stopping work
/agents recover dismiss <worker-id>     # dismiss all captured unresolved runs of this worker
/agents recover check                   # check already-queued work at public idle
```

An uncertain retry requires a duplicate-risk confirmation; a prior send may still arrive. Session/state are rechecked after confirmation. Dismissal affects captured runs, not future runs or live execution. `get_subagent_result` can retrieve the latest captured terminal result when the live manager no longer has that worker; RPC consumption can acknowledge it too. Full captured results remain retrievable after consumption, but this **does not restore execution, transcripts missing from disk, arbitrary cross-restart resume, or usage accounting**.

Durability is bounded by Pi's session persistence: ephemeral sessions, pre-conversation deferred writes, failed writes, a crash before capture and filesystem/power-loss failures cannot be guaranteed recoverable. Public session-tree evidence is not an independent disk-commit or fsync acknowledgement; it is re-derived after reopen. Legacy `subagents:record` entries lack delivery identity and are reported as unknown rather than automatically replayed. There is no crash-atomic exactly-once delivery promise. If session ownership is unavailable or a terminal snapshot cannot be validated/captured, the extension warns and leaves the live result retrievable; it does not send an untracked notification into an unknown session or claim restart recovery. See [host boundaries](../pi-host-boundaries.md).

### Worktrees

Pi creates a temporary worktree automatically when a worker requests `isolation: "worktree"`. Ordinary workers use the current checkout. In the TUI, the launch returns a worker ID while Git prepares the worktree. If preparation fails, the worker never starts and the failure is reported under that same ID. The worktree starts from committed files and cannot see uncommitted changes in the original checkout.

**Changes in an automatic worktree are committed to a `pi-agent-*` branch on completion, and the temporary worktree is removed.** Set `worktreeIsolation: false` to disable this capability. A requested worktree that cannot be created fails rather than silently falling back; the user setting that disables the feature still prevents worktree creation.

## Settings

Global defaults live in `<agentDir>/subagents.json` (normally `~/.pi/agent/subagents.json`). Project overrides live in `<cwd>/.pi/subagents.json`. The UI writes only project settings. Unknown and removed settings are ignored.

| Setting | Default | Purpose |
|---|---|---|
| `maxConcurrent` | `10` | Background-worker pool |
| `maxConcurrentForeground` | `0` | Independent blocking-spawn pool; `0` is unlimited |
| `defaultMaxTurns` | `0` | Default turn limit; `0` is unlimited |
| `graceTurns` | `5` | Wrap-up allowance after the limit |
| `backgroundByDefault` | `true` | Default for launches and resumes outside the TUI |
| `scopeModels` | `false` | Check explicit model choices against Pi's enabled-model list |
| `rememberAgents` | `true` | Persist child sessions |
| `outputTranscript` | `true` | Write temporary transcript files |
| `worktreeIsolation` | `true` | Allow automatic worktrees |
| `toolDescriptionMode` | `"full"` | `full`, `compact`, or `custom` tool instructions |
| `widgetMode` | `"background"` | `all`, `background`, or `off` |
| `fleetView` | `false` | Show the navigable worker list instead of the widget |
| `reportUsage` | `false` | Include worker spend in parent totals |
| `showCost` | `false` | Show estimated cost |
| `showModel` | `true` | Show model and thinking in the widget; set to `false` to hide them |
| `sectionColors` | `false` | Theme-color goal/model/thinking fields |
| `viewerMarkdown` | `"assistant"` | `off`, `assistant`, or `all` |

**Stall warnings.** If the main agent or a worker produces no output for 120 seconds, Pi shows the elapsed time and how to stop the affected agent. Main-session context compaction has a separate elapsed deadline using the same delay; branch summaries are not watched. Nothing stops or retries automatically. Set `stallWarningSeconds` in `subagents.json` (global or project) to change the delay, or set it to `0` to turn off both warnings. Pi reads it at session start; it is not in `/agents` Settings. See [stall warnings](../model-stall-warning-plan.md).

The widget and FleetView are mutually exclusive. Enabling either disables the other; if legacy settings enable both, `widgetMode` takes precedence.

Foreground resume reuses an existing session and is outside the blocking-spawn pool. Handing a foreground worker to the background does not suspend work if the background pool is full.

With `reportUsage`, worker spend reaches the parent through subsequent worker-tool results; the footer can lag background completion. Costs are Pi's estimates, not billing receipts. The parent context percentage is not increased by child usage.

`scopeModels` rejects explicit out-of-scope choices. An inherited parent model may proceed with a warning. Only exact enabled `provider/modelId` entries are currently interpreted by this extension; no configured allowlist means no additional scope check.

Custom tool instructions come from `.pi/agent-tool-description.md`, falling back to `<agentDir>/agent-tool-description.md`. Missing or empty files fall back to the full description. `{{agentDir}}` and `{{isolationGuideline}}` are the retained placeholders; there are no profile-list or scheduling placeholders. Description-mode changes apply on the next Pi session.

## Integrations

[RPC reference](rpc.md) covers the plain-worker spawn contract and reply envelopes. The protocol is **version 3**: profile-based v2 spawn payloads are not supported.

Lifecycle events remain available through `pi.events`:

| Event | Meaning |
|---|---|
| `subagents:created` | Background tool spawn, resume or foreground handoff |
| `subagents:started` | Worker starts running, including queued work |
| `subagents:completed` / `subagents:failed` | Settled result, status and usage |
| `subagents:steered` | Steering accepted |
| `subagents:compacted` | Child session compacted |
| `subagents:usage` | Per-message worker spend |
| `subagents:disposed` | Shutdown complete; no further child usage follows |
| `subagents:ready` | RPC handlers are bound to the active session |
| `subagents:settings_loaded` / `subagents:settings_changed` | Operational settings applied or changed |

Lifecycle events describe workers managed by the main agent; the usage ledger reports each message once. The read-only `Symbol.for("pi-subagents:manager").getRecord(id)` lookup remains available. Quarterdeck uses that lookup and the created/started/completed/failed events for background-work tracking.

## Development

```sh
# Select the worker test files covering your change, not all worker suites.
npm run test:workers -- tests/workers/completion-outbox.test.ts
npm run lint
npm run typecheck
```

See [testing guidance](../testing.md) for file/name filters, affected-consumer coverage, and full-check criteria. `npm run check` is an explicit full-package check, not the default follow-up to focused tests. Tests use synthetic model responses; no provider calls are required. See [AGENTS.md](../../AGENTS.md) for repository rules.

## Architecture

- `src/workers/index.ts`: default worker registrar; tools, lifecycle wiring, UI registration and settings menu.
- `src/workers/invocation-config.ts`, `src/workers/types.ts`: flat launch configuration and worker records.
- `src/workers/agent-manager.ts`, `src/workers/agent-runner.ts`: execution, concurrency, cancellation, resume and cleanup.
- `src/workers/completion-outbox.ts`: safe-boundary completion delivery.
- `src/workers/ui/`: widget, FleetView, conversation viewer and keyboard helpers.
- `src/workers/settings.ts`, `src/workers/usage.ts`: operational settings and accounting.
- `src/workers/cross-extension-rpc.ts`: in-process integration contract.
- `tests/workers/`: retained worker suite, loading the worker registrar rather than the combined entrypoint.
- [Custom tool instructions](../../examples/workers/agent-tool-description.md): retained template.

## License

MIT — original extension by tintinweb; see [license](../../licenses/pi-subagents.txt).
