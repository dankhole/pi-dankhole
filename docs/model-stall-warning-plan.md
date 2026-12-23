# Model stall warnings in Pi

Pi warns when a normal assistant request stops producing output, even if the connection still sends keepalives. The warning is informational: it never cancels, retries, or sends a request. `stallWarningSeconds` defaults to 120; set it to `0` to disable warnings. The global and project `subagents.json` files are read at session start; the setting is not in the `/agents` menu.

## What is watched

- The main agent and every worker prompt, including foreground/background launches and resumes. The main agent arms at Pi's `context` hook; workers arm after the child agent's context transform. Both run after request preparation, including routed-model compaction.
- Assistant output updates reset the silence timer. An open connection, a keepalive, or an assistant message opening without output does not. An assistant message ending, an abort, or run/session teardown ends the warning. Tool execution, retry backoff, and compaction and branch-summary requests are not watched.
- The footer shows `main: no output 2m · Esc to stop`, the affected worker, or a count when several are stalled. Workers also show the warning in their widget, fleet, viewer, and foreground card. The widget and passive fleet promote stalled workers; the fleet keeps its usual row order while navigating. Elapsed labels update while stalled; timers are unref'd and cleared on recovery or teardown.

## Events and diagnostics

`pi-dankhole:model-stall` is a versioned event defined in [`src/session/stall-watch.ts`](../src/session/stall-watch.ts). Every `stalled` is followed by one `recovered` or `ended` with the same `stallId`. A later silence in the same request gets a new ID. If a subscriber aborts synchronously, subscribers still receive the events in that order. Worker aborts dispose the monitor without removing the live session listener during dispatch.

`pi-dankhole:model-call` is a parent-session custom entry for normal calls whose longest silence was at least 30 seconds, even when the warning is disabled. It records the scope, worker ID if applicable, provider and model, timing, stop reason, whether a stall occurred, and response ID when available. It contains no prompt or reply text. Main and worker entries queued during a parent turn flush at `turn_end` or `agent_end`, after Pi persists the assistant message. Pending entries also flush on shutdown if the original session is still current; they are never written to a replacement session.

## Verification

Use synthetic Pi streams to verify silence, keepalives, steady output, retries, routed compaction, child and parent aborts, and persistence after an awaited message handler. Render the footer and worker surfaces at narrow and wide terminal widths; verify that stall, elapsed tick, and recovery request a repaint in the conversation viewer. No live provider calls are needed.
