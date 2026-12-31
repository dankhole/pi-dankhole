# Pi Dankhole

Personal Pi customizations in one package, with separate feature modules.

**Configured as the single personal extension package.** The global `pi-subagents` package entry has been replaced with this path and the `compact-tools` autoload symlink removed; both original source directories remain intact. New sessions use this package. Existing sessions need `/reload` after active workers finish. Never load the old extensions alongside it: duplicate tool registrations, UI adapters and lifecycle handlers would compete.

## Modules

| Path | Responsibility |
|---|---|
| `src/index.ts` | Sole Pi entrypoint; composes workers then interface features |
| `src/workers/` | Plain worker execution, scope, completion delivery, resume, usage and worker UI |
| `src/questions/` | Persistent questions, answer UI and its accessibility palette |
| `src/styling/` | Compact tool rows, grouping, transcript panels, pinned prompt, input/status presentation |
| `src/session/` | Request-local prompt guidance, stall monitoring, opt-in Codex recovery and diagnostics, optional macOS keep-awake |
| `src/settings/interface.ts` | Existing interface settings and settings command |
| `vendor/` | Attributed third-party helpers and licenses |

Feature modules retain their own state and shutdown cleanup. Questions are not part of worker orchestration. Settings files remain separate; the interface settings command is now `/dankhole`.

- Worker settings: `~/.pi/agent/subagents.json`, with project overrides in `.pi/subagents.json`.
- Interface settings: `~/.pi/agent/compact-tools.json`.
- Commands: `/agents`, `/compaction-recovery`, `/dankhole`, `/latest-input`, `/provider-trace`, `/q`, and `/questions`.
- Quarterdeck's existing worker events and manager-registry lookup remain unchanged.
- Worktrees and namespaced memory remain supported; profiles, nesting, scheduling, workflows and grouped completion strategies stay removed.

See [workers](docs/workers/README.md), [worker RPC](docs/workers/rpc.md), [interface and questions](docs/interface.md), [stall warnings](docs/model-stall-warning-plan.md), and [migration/reconciliation](docs/migration.md).

## Prompt guidance

The combined extension removes Pi's exact default **“Be concise in your responses”** rule from outgoing model requests. The global `AGENTS.md` Communication section defines useful concision instead: enough plain-English context to understand and act, without unnecessary process detail.

This request-local hook preserves dynamic tool guidance, documentation, project instructions, skills, and saved transcripts. It does not install `SYSTEM.md` or replace the full prompt. Explicit custom/forced prompts, current rules overrides, and explicit contributed brevity guidance are left alone. Historical rules sections have no provenance: after resume, an unobserved override using the identical default wrapper and bullet cannot be distinguished from Pi's default. Only that exact bullet in a structured rules section is eligible; prose and other sections are untouched.

## Codex request diagnostics

After two consecutive Codex `Request blocked` errors in the main chat, Pi Dankhole pauses automatic worker notifications, not the workers. Use `/agents recover` to inspect results without starting a turn. A successful main reply or tool call resumes delivery. `/agents recover check` can deliberately send queued results when idle and may start another request. See [completion recovery](docs/workers/README.md#completion-recovery).

For diagnostics, use `/provider-trace on` in the affected chat before continuing normal work. It records structured Codex request metadata for failures **and** successes, without saving prompts or raw provider events. See [how to capture and compare traces offline](docs/provider-trace.md).

## Codex request recovery (experimental)

Open **`/dankhole`** when idle. Three independent switches are **off by default** and persist in the user’s `compact-tools.json`:

- **Codex chat retry recovery** requests HTTP streaming (SSE) on eligible main and worker retries after a recognized transport failure. Pi 1.12 already remembers some WebSocket failures, so the retry may have used HTTP anyway.
- **Codex compaction retry recovery** requests SSE for the remaining retries of a main-session summary after a WebSocket idle timeout. Compaction does not share chat’s fallback memory. Avoid this option with another custom compactor or required provider-header hooks.
- **Recovery diagnostics** records local metadata only for enabled paths, separately from `/provider-trace`.

Pi controls retry limits and backoff. Esc cancels the main operation; stop workers with the usual controls. Dankhole never replays a prompt, tool or shell command, restarts a worker, or retries because of a stall warning. See the [recovery guide](docs/compaction-recovery.md) for session overrides, logs and host limitations.

## Development

Requires Node.js 22.19+; local development and compatibility checks target Pi **1.12.0**. Pi supplies host modules at runtime; the pinned development dependencies do not update your installed Pi. The interface suite also passes on Pi **1.10.0**, and was previously tested on **1.5.2** and **1.4.0**.

```sh
npm ci --ignore-scripts
npm run lint
npm run typecheck
# Run the test files covering your change; examples and selection map:
# docs/testing.md
```

**Use targeted tests for normal changes.** See [testing guidance](docs/testing.md) for exact commands, affected-consumer coverage, and when to broaden validation. Documentation-only edits need no test run. `npm run build` emits distributable files; it is not an additional routine test gate. `npm run migration:status` is only relevant to source reconciliation.

`npm run check` remains the explicit full check: lint, typecheck, all worker/package Vitest suites, then all interface Node suites. Reserve it for cross-cutting changes, release validation, or an explicit full-suite request; do not automatically run it after focused tests. Tests use synthetic model responses or UI fixtures, not live provider calls. Interface tests use the pinned Pi development host, not the `pi` executable on PATH. Set `PI_PACKAGE_DIR` to another Pi package root to test an alternate interface host.

Performance changes and their validation are described in [extension performance](docs/performance.md). `npm run bench:interface` runs repeatable synthetic panel/pinning and text-transform CPU benchmarks; it does not measure end-to-end input latency.

`migration:status` is read-only: it reports changes in the original projects since capture, including new files in the imported source areas. Use `npm run migration:status -- --check` to exit nonzero when reconciliation is needed. It never overwrites your styling work or the migrated code. It reports source drift, not merge status: changes deliberately applied to both copies will still appear until their baseline is explicitly reconciled.

The latest completed interface reconciliation is recorded in [`migration/interface-sync.json`](migration/interface-sync.json), with source-to-destination paths and SHA-256 hashes for all imported interface files. It includes the question resolver, palette/panel updates, compaction countdown settings, and keep-awake changes. The original baseline is preserved, so `migration:status` still reports historical source drift.

## Provenance

The initial import includes the originals' uncommitted work, not just their Git HEADs. Exact source fingerprints are in `migration/sources.json`; local immutable baseline copies are in ignored `.migration/` for later comparison. Neither original repository was moved or modified.

This is a private personal package. Upstream notices are preserved in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md), `licenses/`, and `vendor/`.
