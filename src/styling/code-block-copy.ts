import { randomUUID } from "node:crypto";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { type Component, type Markdown, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";

export const COPY_LABEL = "[Copy]";

type Hit = { column: number; text: string };
type Frame = { width: number; source: readonly string[]; rows: readonly string[]; hits: Map<number, Hit> };

/** Bridge the public Markdown transform to native, local mouse coordinates.
 * The nonce tags only our generated button cells, never label text in prose.
 * Tags are zero-width during Markdown layout and removed before native paint.
 * Payloads live with one Markdown component's current render, not in a global
 * history index, terminal escape sequence, or message-id keyed cache. */
export class CodeBlockCopies {
  private capture: { bodies?: string[] } | undefined;
  private readonly marker = `\x1b]9999;pi-copy-${randomUUID()}:`;
  private readonly pattern = new RegExp(`${this.marker}(\\d+)\x07`, "g");
  private busy = false;

  constructor(private readonly write: (text: string) => Promise<void>, private readonly ui: () => ExtensionUIContext | undefined) {}

  tag(lines: string[]): string | undefined {
    if (!this.capture) return undefined;
    const text = stripTerminalSequences(lines.join("\n"));
    if (!text) return undefined;
    this.capture.bodies ??= [];
    const index = this.capture.bodies.push(text) - 1;
    return `${this.marker}${index}\x07`;
  }

  bind(component: Markdown, isCurrent: () => boolean) {
    const target: Component = component;
    if (target.handleMouse) return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(target, "handleMouse");
    let frame: Frame | undefined;
    let pressed: Hit | undefined;
    let disposed = false;
    const capture: { bodies?: string[] } = {};
    const handler: NonNullable<Component["handleMouse"]> = event => {
      if (disposed || !isCurrent() || !frame || event.width !== frame.width) return;
      const hit = frame.hits.get(event.y);
      const onButton = hit && event.x >= hit.column && event.x < hit.column + COPY_LABEL.length
        && event.button === "left" && !event.shift && !event.alt && !event.ctrl;
      if (event.type === "press") {
        pressed = onButton ? hit : undefined;
        if (pressed) return { handled: true, render: false };
      } else if (event.type === "click") {
        const copy = onButton && pressed === hit ? hit : undefined;
        pressed = undefined;
        if (copy) {
          void this.copy(copy.text, () => !disposed && isCurrent());
          return { handled: true, render: false };
        }
      }
    };
    Object.defineProperty(target, "handleMouse", { configurable: true, writable: true, value: handler });
    return {
      render: (width: number, native: Component["render"]): readonly string[] => {
        const previous = this.capture;
        this.capture = capture;
        let source: readonly string[];
        let bodies: string[] | undefined;
        try { source = native.call(component, width); }
        finally { this.capture = previous; bodies = capture.bodies; capture.bodies = undefined; }
        if (frame?.source === source && frame.width === width && !bodies) return frame.rows;
        const hits: Frame["hits"] = new Map();
        const payloads = bodies;
        const rows = payloads ? source.map((line, row) => line.replace(this.pattern, (marker: string, index: string, offset: number) => {
          const text = payloads[Number(index)];
          if (text !== undefined && line.startsWith(COPY_LABEL, offset + marker.length)) {
            hits.set(row, { column: visibleWidth(line.slice(0, offset)), text });
          }
          return "";
        })) : source;
        frame = { width, source, rows, hits };
        return rows;
      },
      dispose: () => {
        disposed = true;
        frame = pressed = undefined;
        if (target.handleMouse === handler) {
          if (descriptor) Object.defineProperty(target, "handleMouse", descriptor);
          else delete target.handleMouse;
        }
        component.invalidate();
      },
    };
  }

  private async copy(text: string, isCurrent: () => boolean) {
    const ui = this.ui();
    if (!ui || this.busy) return;
    this.busy = true;
    let copied = false;
    try { await this.write(text); copied = true; }
    catch { /* Report clipboard failure without echoing code or process output. */ }
    finally { this.busy = false; }
    if (this.ui() !== ui || !isCurrent()) return;
    if (copied) ui.notify("Code block copied to clipboard.", "info");
    else ui.notify("Could not copy code block to the clipboard.", "warning");
  }
}
