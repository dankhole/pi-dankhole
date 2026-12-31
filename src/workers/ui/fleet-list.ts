/**
 * fleet-list.ts — Claude Code-style "FleetView" list rendered below the editor.
 *
 * Shows `main` + each running/queued subagent as a navigable list. Pressing ↓ (or
 * ←) at an empty prompt activates the list; ↑/↓ move the selection (filled ● marker),
 * Enter opens the selected agent's live conversation overlay, Esc returns to the prompt.
 * A viewer stays open when its agent finishes; finished agents linger briefly in the list.
 *
 * Mechanics (see plan): the list is a `belowEditor` widget (render-only), and ALL key
 * handling goes through `onTerminalInput` — which fires before the focused editor and
 * can `consume` keys — gated on `getEditorText() === ""` so normal typing is untouched.
 */

import { isKeyRelease, Key, matchesKey, type ScrollViewScrollbar, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { renderAgentName } from "../agent-color.js";
import type { AgentManager } from "../agent-manager.js";
import type { AgentRecord, ViewerMarkdownMode } from "../types.js";
import { getLifetimeCost, getLifetimeTotal } from "../usage.js";
import { workerRecoveryActivity } from "../worker-recovery.js";
import { renderWorkerStall } from "../worker-stall.js";
import { type AgentActivity, formatCost, formatMs, type Theme } from "./agent-widget.js";
import { ConversationViewer, getConversationOverlayOptions, type ViewerBackgroundAction } from "./conversation-viewer.js";

/** Widget key for the below-editor fleet list. */
const FLEET_KEY = "fleet";
/** Max agent rows shown at once; extras collapse into a "↓ N more" indicator. */
const MAX_AGENT_ROWS = 5;
/** Re-render cadence so elapsed/token stats tick while agents run. */
const TICK_MS = 200;
/** How long a finished agent lingers in the list before it drops out. */
const FINISHED_LINGER_MS = 4000;

/** Minimal UI surface the FleetView needs from `ctx.ui` (structural subset). */
export type FleetUICtx = {
  setWidget(
    key: string,
    content: undefined | ((tui: any, theme: Theme) => { render(width: number): string[]; invalidate(): void; dispose?(): void }),
    options?: { placement?: "aboveEditor" | "belowEditor" },
  ): void;
  onTerminalInput(handler: (data: string) => { consume?: boolean; data?: string } | undefined): () => void;
  getEditorText(): string;
  notify(message: string, type?: "info" | "warning" | "error"): void;
  custom<T>(
    factory: (tui: any, theme: Theme, keybindings: any, done: (result: T) => void) => { render(width: number): string[]; invalidate(): void; dispose?(): void },
    options?: { overlay?: boolean; overlayOptions?: unknown; onHandle?: (handle: unknown) => void },
  ): Promise<T>;
};

type MainEntry = { kind: "main" };
type AgentEntry = { kind: "agent"; record: AgentRecord };
type FleetEntry = MainEntry | AgentEntry;
type FleetSnapshot = { entries: FleetEntry[]; hasActive: boolean };

/** Whole elapsed minutes, using the same rounding as the other worker surfaces. */
export function formatFleetElapsed(ms: number): string {
  return formatMs(ms);
}

/** `↓ 13.1k tokens` — down-arrow prefix, compact magnitude, plural "tokens". */
export function formatFleetTokens(count: number): string {
  let compact: string;
  if (count >= 1_000_000) compact = `${(count / 1_000_000).toFixed(1)}M`;
  else if (count >= 1_000) compact = `${(count / 1_000).toFixed(1)}k`;
  else compact = `${count}`;
  return `↓ ${compact} tokens`;
}

/**
 * Place `right` flush to `width`, truncating `left` first so the stats survive.
 * The final clamp guarantees the line never exceeds `width` (which would wrap and
 * desync pi's line-diff → flicker) even on a terminal too narrow for the stats.
 */
function rightAlign(left: string, right: string, width: number): string {
  const rightW = visibleWidth(right);
  const maxLeft = Math.max(0, width - rightW - 1);
  const leftClamped = truncateToWidth(left, maxLeft);
  const gap = Math.max(1, width - visibleWidth(leftClamped) - rightW);
  return truncateToWidth(leftClamped + " ".repeat(gap) + right, width);
}

export class FleetList {
  private ui: FleetUICtx | undefined;
  private tui: any | undefined;
  private inputUnsub: (() => void) | undefined;
  private widgetRegistered = false;
  private timer: ReturnType<typeof setInterval> | undefined;

  private enabled = true;
  /** Whether arrow keys currently navigate the list (vs. flow to the editor). */
  private active = false;
  /** 0 = `main`, 1..N = subagents. */
  private selectedIndex = 0;
  /** Set while a conversation overlay is open; calling it closes the overlay. */
  private viewerClose: (() => void) | undefined;
  private viewingAgentId: string | undefined;

  constructor(
    private manager: AgentManager,
    private agentActivity: Map<string, AgentActivity>,
    /**
     * Read live at render time. Whether each row shows an estimated cost after
     * its token count. Defaults to off — the extension supplies the user's
     * `showCost` setting.
     */
    private showCost: () => boolean = () => false,
    /**
     * The user's `viewerMarkdown` setting, for a conversation overlay opened
     * from here. Read live rather than captured, because the viewer's `m` key
     * changes it while the overlay is up. Omitted → the viewer's own default.
     */
    private viewerMarkdown?: () => ViewerMarkdownMode,
    /**
     * Persist a mode chosen with `m` in that overlay, so the key means the same
     * thing here as it does from `/agents` — one setting, not one per entry
     * point. Omitted → `m` still cycles, viewer-locally.
     */
    private onViewerMarkdown?: (mode: ViewerMarkdownMode) => void,
    private scrollbarMode: () => ScrollViewScrollbar = () => "auto",
    /**
     * The viewer's `b` for this row's run, supplied by the extension: only it
     * knows which runs have a tool call waiting to be released, and it owns the
     * widget this list shares with. Omitted → no `b` affordance.
     */
    private backgroundAction?: (record: AgentRecord, notify: (message: string) => void) => ViewerBackgroundAction,
  ) {}

  // ---- Lifecycle ----

  setEnabled(enabled: boolean): void {
    if (enabled === this.enabled) return;
    this.enabled = enabled;
    if (!enabled) this.active = false;
    this.update();
  }

  /** Capture the UI context and (re)register the global input handler. */
  setUICtx(ui: FleetUICtx): void {
    if (ui === this.ui) return;
    this.inputUnsub?.();
    this.ui = ui;
    this.widgetRegistered = false;
    this.tui = undefined;
    this.inputUnsub = ui.onTerminalInput(data => this.handleKey(data));
  }

  /** Read-only diagnostics; does not create or refresh presentation. */
  getRefreshTimerCount(): number {
    return this.timer === undefined ? 0 : 1;
  }

  /** Ensure the re-render timer is running (called when an agent spawns). */
  ensureTimer(): void {
    // A late spawn/finally callback after dispose has no UI to update; update()
    // would return early forever without clearing an interval created here.
    if (this.ui && this.enabled && !this.timer) this.timer = setInterval(() => this.update(), TICK_MS);
  }

  /**
   * Called when an agent finishes. The viewer (if open on it) stays open so the
   * final output remains readable, and the row lingers in the list — just refresh.
   */
  onAgentFinished(_id: string): void {
    this.update();
  }

  dispose(): void {
    // Widget removal can synchronously invalidate it. Detach first so neither
    // that callback nor a later overlay close can revive UI or its timer.
    const ui = this.ui;
    this.ui = undefined;
    if (this.timer) { clearInterval(this.timer); this.timer = undefined; }
    this.inputUnsub?.();
    this.inputUnsub = undefined;
    if (this.viewerClose) { this.viewerClose(); this.viewerClose = undefined; }
    this.viewingAgentId = undefined;
    if (ui && this.widgetRegistered) ui.setWidget(FLEET_KEY, undefined);
    this.widgetRegistered = false;
    this.tui = undefined;
    this.active = false;
  }

  /** Re-register/refresh the below-editor widget; clears it when nothing remains. */
  update(snapshot?: FleetSnapshot): void {
    if (!this.ui) return;
    const current = this.enabled ? snapshot ?? this.roster() : { entries: [], hasActive: false };
    const roster = current.entries;
    const hasRows = roster.length > 1;

    if (!hasRows) {
      if (this.widgetRegistered) {
        this.ui.setWidget(FLEET_KEY, undefined);
        this.widgetRegistered = false;
        this.tui = undefined;
      }
      // Pending sessions must still be discovered even with no visible rows.
      if (current.hasActive) this.ensureTimer();
      else if (this.timer) { clearInterval(this.timer); this.timer = undefined; }
      this.active = false;
      this.selectedIndex = 0;
      return;
    }

    this.selectedIndex = this.selectionIn(roster);
    // A viewed result remains listed indefinitely, but its stats are frozen.
    // Include workers awaiting a session: their session-created callbacks do
    // not necessarily refresh the fleet, so the tick must discover them later.
    const now = Date.now();
    const needsTimer = current.hasActive || roster.some(entry => entry.kind === "agent"
      && entry.record.completedAt != null && now - entry.record.completedAt < FINISHED_LINGER_MS);
    if (needsTimer) this.ensureTimer();
    else if (this.timer) { clearInterval(this.timer); this.timer = undefined; }

    if (!this.widgetRegistered) {
      this.ui.setWidget(FLEET_KEY, (tui, theme) => {
        this.tui = tui;
        return {
          render: (w: number) => this.renderBar(w, theme),
          invalidate: () => {
            this.widgetRegistered = false;
            this.tui = undefined;
            // Static viewed results have no tick to pick up a changed theme.
            this.update();
          },
        };
      }, { placement: "belowEditor" });
      this.widgetRegistered = true;
    } else {
      this.tui?.requestRender();
    }
  }

  // ---- Roster ----

  /**
   * Earliest-launched first when navigating; show stalled workers first only
   * in passive display. Every row is openable (has a session), so Enter
   * never dead-ends. Included: running/queued, plus the agent currently being
   * viewed, plus recently-finished ones (they linger briefly before dropping out).
   * Pending agents with no session yet are hidden until they start.
   * (`listAgents()` is newest-first, so we re-sort.)
   */
  private roster(): FleetSnapshot {
    const records = this.manager.listAgents();
    const now = Date.now();
    return {
      // Carry activity alongside the visible roster so navigation/close can
      // share one fresh manager read without losing session-less workers.
      hasActive: records.some(a => a.status === "running" || a.status === "queued"),
      entries: [
        { kind: "main" },
        ...records.filter(a => a.session && (
          a.status === "running" || a.status === "queued"
          || a.id === this.viewingAgentId
          || (a.completedAt != null && now - a.completedAt < FINISHED_LINGER_MS)
        )).sort((a, b) => (this.active ? 0 : Number(b.status === "running" && !!b.stall)
          - Number(a.status === "running" && !!a.stall)) || a.startedAt - b.startedAt)
          .map(record => ({ kind: "agent" as const, record })),
      ],
    };
  }

  private selectionIn(roster: FleetEntry[]): number {
    return Math.max(0, Math.min(this.selectedIndex, roster.length - 1));
  }

  // ---- Key handling ----

  /** Returns `{consume:true}` to swallow a key, or undefined to let it through. */
  handleKey(data: string): { consume?: boolean; data?: string } | undefined {
    if (!this.enabled || !this.ui) return undefined;
    // Input listeners receive BOTH key-press and key-release (the kitty protocol
    // emits both, and matchesKey matches either) — act on press only, or every
    // tap would move/fire twice. Repeats still pass through for held-key nav.
    if (isKeyRelease(data)) return undefined;
    // While an overlay is open, let it own all input. Checked before the focus
    // test below, which would otherwise read the dialog holding the keyboard as
    // "the user left the list" and reset the selection out from under it.
    if (this.viewerClose) return undefined;
    // Input listeners fire BEFORE the focused component, and dialogs
    // (ctx.ui.select/confirm/input, pi's own menus) swap the prompt editor out
    // while getEditorText() still reads the detached — empty — editor. So when
    // anything but the editor owns the keyboard, stay out of its keys (#123).
    if (!this.editorHasFocus()) {
      if (this.active) this.deactivate();
      return undefined;
    }

    if (!this.active) {
      // Activate: ↓ or ← at an empty prompt moves focus into the list.
      const isActivator = matchesKey(data, "down") || matchesKey(data, "left");
      if (isActivator && this.ui.getEditorText() === "") {
        const snapshot = this.roster();
        if (snapshot.entries.length > 1) {
          this.active = true;
          this.selectedIndex = 0;
          this.update(snapshot);
          return { consume: true };
        }
      }
      return undefined;
    }

    // Share one fresh roster across selection, clamping and refresh.
    const snapshot = this.roster();
    const roster = snapshot.entries;
    const selected = this.selectionIn(roster);
    // Active — arrows navigate, Enter opens, Esc / Up-past-top exits.
    if (matchesKey(data, "down")) {
      this.selectedIndex = Math.min(roster.length - 1, selected + 1);
      this.update(snapshot);
      return { consume: true };
    }
    if (matchesKey(data, "up")) {
      if (selected === 0) { this.deactivate(snapshot); return { consume: true }; }
      this.selectedIndex = selected - 1;
      this.update(snapshot);
      return { consume: true };
    }
    if (matchesKey(data, "escape")) { this.deactivate(snapshot); return { consume: true }; }
    if (matchesKey(data, Key.enter)) { this.openSelected(snapshot); return { consume: true }; }

    // Any other key cancels navigation and flows to the editor.
    this.deactivate(snapshot);
    return undefined;
  }

  /**
   * True when pi's prompt editor owns the keyboard. The editor is pluggable
   * (ui.setEditorComponent) and need not extend `Editor` (#374), so match pi-tui's
   * `EditorComponent` contract instead: `getText` + `setText`, which pi calls on
   * every editor and none of pi's dialogs, selectors or overlays implement.
   * `focusedComponent` is TUI-private (no public accessor), hence the best-effort
   * peek: unknowable focus (no tui seen yet, nothing focused) counts as the
   * editor so activation keeps working.
   */
  editorHasFocus(): boolean {
    const focused = (this.tui as { focusedComponent?: unknown } | undefined)?.focusedComponent;
    if (focused == null) return true;
    const c = focused as { getText?: unknown; setText?: unknown };
    return typeof c.getText === "function" && typeof c.setText === "function";
  }

  private deactivate(snapshot?: FleetSnapshot): void {
    this.active = false;
    this.selectedIndex = 0;
    this.update(snapshot);
  }

  private openSelected(snapshot: FleetSnapshot): void {
    const entry = snapshot.entries[this.selectionIn(snapshot.entries)];
    if (!entry || entry.kind === "main") {
      // `main` = return to the prompt; the native transcript is already shown.
      this.deactivate(snapshot);
      return;
    }
    const record = entry.record;
    if (!this.ui) return;
    if (!record.session) {
      this.ui.notify(`Agent is ${record.status} — no session available.`, "info");
      return;
    }
    const session = record.session;
    const activity = this.agentActivity.get(record.id);
    this.viewingAgentId = record.id;
    let overlayOptions = getConversationOverlayOptions({ mode: "regular" });

    void this.ui.custom<undefined>(
      (tui, theme, keybindings, done) => {
        overlayOptions = getConversationOverlayOptions(tui);
        this.viewerClose = () => done(undefined);
        return new ConversationViewer(
          tui,
          session,
          record,
          activity,
          theme,
          done,
          () => {
            if (this.manager.abort(record.id)) this.ui?.notify(`Stopped "${record.description}".`, "info");
          },
          keybindings,
          (message: string) => this.manager.steer(record.id, message),
          this.showCost(),
          this.viewerMarkdown,
          this.onViewerMarkdown,
          this.scrollbarMode(),
          this.backgroundAction?.(record, message => this.ui?.notify(message, "info")),
        );
      },
      {
        overlay: true,
        overlayOptions: () => overlayOptions,
      },
    ).then(() => this.clearViewer(), () => this.clearViewer());
  }

  /** Reset overlay state and return to the list (on close, auto-close, or error). */
  private clearViewer(): void {
    // Keep the cursor on the agent we were viewing — re-resolve by id so it
    // still feels natural if the list reordered (an earlier agent finished)
    // while the overlay was open. If that agent is gone, leave the index for
    // update()'s clamp to settle.
    const snapshot = this.roster();
    const roster = snapshot.entries;
    const viewed = this.viewingAgentId;
    if (viewed !== undefined) {
      const idx = roster.findIndex(e => e.kind === "agent" && e.record.id === viewed);
      if (idx >= 0) this.selectedIndex = idx;
    }
    this.viewerClose = undefined;
    this.viewingAgentId = undefined;
    const now = Date.now();
    // Closing a viewer removes its special retention without another fetch/sort.
    this.update({ ...snapshot, entries: roster.filter(e => e.kind === "main"
      || e.record.status === "running" || e.record.status === "queued"
      || (e.record.completedAt != null && now - e.record.completedAt < FINISHED_LINGER_MS)) });
  }

  // ---- Rendering ----

  private renderBar(width: number, theme: Theme): string[] {
    const { entries } = this.roster();
    const rows = entries.slice(1) as AgentEntry[];
    if (rows.length === 0) return [];
    // Clamp locally in case rows have expired since the last update().
    const sel = this.selectionIn(entries);

    const hint = this.active
      ? "↑↓ select · enter view · esc back"
      : "esc to interrupt · ← for agents · ↓ to manage";
    const lines: string[] = [];
    lines.push(truncateToWidth("  " + theme.fg("dim", hint), width));
    lines.push("");
    lines.push(truncateToWidth(`  ${this.bullet(0, sel, theme)} main`, width));

    // Window the rows so the selected one stays visible.
    const visible = Math.min(MAX_AGENT_ROWS, rows.length);
    const selRow = Math.max(0, sel - 1);
    const start = selRow < visible ? 0 : selRow - visible + 1;
    const hiddenBelow = rows.length - (start + visible);

    if (start > 0) lines.push(rightAlign("", theme.fg("dim", `↑ ${start} more`), width));
    for (let a = start; a < start + visible; a++) {
      const row = rows[a];
      lines.push(this.renderAgentRow(a + 1, sel, row.record, width, theme));
      if (row.record.status === "running" && row.record.stall) {
        lines.push(truncateToWidth(renderWorkerStall(theme, "    ⎿ ", row.record.stall), width));
      } else if (row.record.status !== "queued") {
        const recovery = workerRecoveryActivity(row.record.session);
        if (recovery) lines.push(truncateToWidth(theme.fg("dim", `    ⎿ ${recovery}`), width));
      }
    }
    if (hiddenBelow > 0) lines.push(rightAlign("", theme.fg("dim", `↓ ${hiddenBelow} more`), width));
    // pi stacks below-editor widgets directly on its footer with no spacer (#351).
    lines.push("");

    return lines;
  }

  private bullet(rosterIndex: number, sel: number, theme: Theme): string {
    return rosterIndex === sel ? theme.fg("accent", "●") : theme.fg("dim", "○");
  }

  private renderAgentRow(rosterIndex: number, sel: number, record: AgentRecord, width: number, theme: Theme): string {
    const selected = rosterIndex === sel;
    const goal = renderAgentName(record.description, theme, { fallbackColor: selected ? "text" : "muted" });
    const left = `  ${this.bullet(rosterIndex, sel, theme)} ${goal}`;
    // The record outlives the activity tracker and retains the worker's
    // lifetime spend across completion and resume.
    const tokens = getLifetimeTotal(record.lifetimeUsage);
    const elapsedMs = (record.completedAt ?? Date.now()) - record.startedAt; // freezes once finished
    const cost = this.showCost() ? formatCost(getLifetimeCost(record.lifetimeUsage)) : "";
    const stats = `${formatFleetElapsed(elapsedMs)} · ${formatFleetTokens(tokens)}${cost ? ` · ${cost}` : ""}`;
    const right = selected ? theme.fg("text", stats) : theme.fg("dim", stats);
    return rightAlign(left, right, width);
  }
}
