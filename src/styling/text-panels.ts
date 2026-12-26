import { copyToClipboard, type ExtensionAPI, type ExtensionUIContext, highlightCode, type MarkdownTransformContext, type Theme, type ThemeColor } from "@earendil-works/pi-coding-agent";
import { backgroundAnsi, foregroundAnsi, mixColors, parseColor, stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { COPY_LABEL, CodeBlockCopies } from "./code-block-copy.ts";

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

// Inline code protects literal content from Markdown and Pi's math tokenizer.
// Choose a delimiter longer than any run in the content. The extra space at each
// end is removed by CommonMark, preserving the original indentation/padding.
// Styling belongs inside this protection too: ANSI's '[' can otherwise open a
// Markdown link completed by literal content such as ']](path)'.
function literal(text: string): string {
  const fence = "`".repeat(Math.max(0, ...(text.match(/`+/g) ?? []).map(run => run.length)) + 1);
  return `${fence} ${text} ${fence}`;
}

const isPlaintext = (language: string) => /^(?:text|plaintext|txt)$/i.test(language);

// Pi's public word wrapper drops whitespace, while column slicing rescans and
// replays all preceding ANSI. Walk source graphemes and highlighted SGRs once;
// only the effective foreground/attributes carry to each new row, never history.
function hardWrap(source: string, highlighted: string, width: number): string[] {
  const ascii = /^[\x20-\x7e]*$/.test(source);
  // Sanitized literal ASCII has no style state or wide graphemes. Slice whole
  // rows instead of allocating/measuring a segment for every source character.
  if (ascii && highlighted === source) {
    const rows: string[] = [];
    for (let offset = 0; offset < source.length; offset += width) rows.push(source.slice(offset, offset + width));
    return rows.length ? rows : [""];
  }
  const styles = new Map<number, string>();
  const track = (parameters: string) => {
    const values = parameters.split(";").map(Number);
    for (let i = 0; i < values.length; i++) {
      const value = values[i];
      if (value === 0) styles.clear();
      else if (value === 38 || value === 48 || value === 58) {
        const count = values[i + 1] === 2 ? 4 : 2;
        if (value === 38) styles.set(38, `\x1b[${values.slice(i, i + count + 1).join(";")}m`);
        i += count;
      } else if ((value >= 30 && value <= 37) || (value >= 90 && value <= 97)) {
        styles.set(38, `\x1b[${value}m`);
      } else if (value === 39) styles.delete(38);
      else if ([1, 2, 3, 4, 7, 9].includes(value)) styles.set(value, `\x1b[${value}m`);
      else if (value === 22) { styles.delete(1); styles.delete(2); }
      else if ([23, 24, 27, 29].includes(value)) styles.delete(value - 20);
    }
  };
  const rows: string[] = [];
  const codes = highlighted.matchAll(/\x1b\[([\d;]*)m/g);
  let next = codes.next();
  let cursor = 0;
  let columns = 0;
  let row = "";
  // Highlighted ASCII still needs the native style walk, but every character
  // has width one. Unicode keeps segmentation over the unstyled source so ANSI
  // boundaries cannot split combining/ZWJ graphemes.
  const segments = ascii ? source : graphemes.segment(source);
  for (const item of segments) {
    const segment = typeof item === "string" ? item : item.segment;
    const size = ascii ? 1 : visibleWidth(segment);
    if (columns && columns + size > width) {
      rows.push(row);
      row = [...styles.values()].join("");
      columns = 0;
    }
    // ANSI may occur inside a grapheme, so locate its end by source UTF-16
    // length rather than segmenting styled substrings and splitting that glyph.
    let end = cursor + segment.length;
    const fits = size <= width;
    while (!next.done && next.value.index < end) {
      const code = next.value;
      end += code[0].length;
      track(code[1]);
      if (!fits) row += code[0];
      next = codes.next();
    }
    // A two-cell glyph cannot fit a one-cell terminal. Omit only that glyph;
    // consume its styles so subsequent text still has the correct foreground.
    if (fits) {
      row += highlighted.slice(cursor, end);
      columns += size;
    }
    cursor = end;
  }
  rows.push(row + highlighted.slice(cursor));
  return rows;
}

const codePalette = {
  dark: { body: parseColor("#242424"), header: parseColor("#303030"), label: parseColor("#b8b8b8"), button: parseColor("#e3e9f0") },
  light: { body: parseColor("#eeeef0"), header: parseColor("#e0e1e4"), label: parseColor("#51555d"), button: parseColor("#283748") },
};
const syntaxTones: readonly ThemeColor[] = ["syntaxKeyword", "syntaxString", "syntaxNumber", "syntaxComment", "syntaxFunction", "syntaxType", "syntaxVariable", "syntaxOperator", "syntaxPunctuation"];

function panelHighlighter(theme: Theme) {
  let subdued: Map<string, string> | undefined;
  return (source: string[], language: string): string[] => {
    const highlighted = highlightCode(source.join("\n"), language);
    // Pi's unsupported-language fallback tints whole lines with mdCodeBlock.
    // It isn't syntax highlighting; give literal text the normal foreground.
    if (highlighted.length === source.length && highlighted.every((line, i) => line === theme.fg("mdCodeBlock", source[i]))) return source;
    if (language === "diff" || language === "patch") return highlighted;
    if (!subdued) {
      const mode = theme.getColorMode();
      const colors = theme.colors;
      subdued = new Map();
      for (const tone of syntaxTones) {
        const ansi = foregroundAnsi(colors[tone], mode);
        if (ansi !== theme.getFgAnsi("text")) subdued.set(ansi, foregroundAnsi(mixColors(colors.text, colors[tone], 0.68, "srgb"), mode));
      }
    }
    const replacements = subdued;
    return highlighted.map(line => line.replace(/\x1b\[(?:38;[\d;]+|[39][0-7])m/g, ansi => replacements.get(ansi) ?? ansi));
  };
}

function panel(body: string[], maxWidth: number, theme: Theme, language: string, highlight: ReturnType<typeof panelHighlighter>, copies?: CodeBlockCopies): string {
  const padding = maxWidth >= 4 ? 1 : 0;
  const limit = Math.max(1, maxWidth - padding * 2);
  // Measure the displayed source, not ANSI styling or raw tab characters.
  const source = body.map(line => stripTerminalSequences(line).replace(/\t/g, "   "));
  const named = !!language && !isPlaintext(language);
  const tag = limit >= COPY_LABEL.length ? copies?.tag(body) : undefined;
  const labelColumns = named ? visibleWidth(language) : 0;
  const headerColumns = labelColumns + (tag ? COPY_LABEL.length + (named ? 1 : 0) : 0);
  let available = Math.min(limit, Math.max(1, headerColumns));
  for (const line of source) {
    if (available === limit) break;
    available = Math.min(limit, Math.max(available, visibleWidth(line)));
  }
  const width = available + padding * 2;
  const palette = codePalette[theme.appearance];
  const fg = theme.getFgAnsi("text");
  const rows: string[] = [];
  const add = (text: string, background = palette.body) => {
    const bg = backgroundAnsi(background, theme.getColorMode());
    // A two-cell grapheme cannot fit a one-cell terminal. Omit that glyph rather
    // than emitting an over-wide line; ordinary wrapping never truncates text.
    text = truncateToWidth(text, available, "");
    // Only host-generated ANSI reaches here. Reapply the panel background after
    // every highlighter SGR, including full resets, without replacing syntax
    // foregrounds. Pi's foreground-reset forms restore the panel's base text.
    const colored = text.replace(/\x1b\[[\d;]*m/g, code =>
      code + bg + (/^\x1b\[(?:0?|39|22;39)m$/.test(code) ? fg : ""));
    const padded = " ".repeat(padding) + colored + " ".repeat(Math.max(0, width - padding - visibleWidth(text)));
    rows.push(literal(theme.style(padded, { fg: "text", bg: background })));
  };
  // Unknown languages deliberately use Pi's literal fallback, never autodetect.
  const highlighted = named ? highlight(source, language) : source;
  if (tag) {
    const labelWidth = available - COPY_LABEL.length;
    const label = named && labelWidth >= 2 ? truncateToWidth(language, labelWidth - 1) : "";
    add(theme.style(label, { fg: palette.label }) + " ".repeat(labelWidth - visibleWidth(label))
      + theme.style(tag + COPY_LABEL, { fg: palette.button, bold: true }), palette.header);
  } else if (named) add(theme.style(truncateToWidth(language, available), { fg: palette.label }), palette.header);
  for (let i = 0; i < source.length; i++) {
    for (const row of hardWrap(source[i], highlighted[i] ?? source[i], available)) add(row);
  }
  if (source.length === 0) add("");
  return rows.join("\n");
}

// CommonMark HTML-block starts, not inline angle-bracket text/autolinks. Known
// block tags may have trailing content; other tags must occupy the whole line.
const blockTag = /^ {0,3}<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|source|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:\s|\/?>|$)/i;
const completeTag = /^ {0,3}(?:<\/[a-z][\w-]*\s*>|<[a-z][\w-]*(?:\s+[a-z_:][\w.:-]*(?:\s*=\s*(?:[^\s"'=<>`]+|'[^']*'|"[^"]*"))?)*\s*\/?>)\s*$/i;
function htmlBlockEnd(line: string): RegExp | "blank" | undefined {
  const tag = /^ {0,3}<(script|pre|style|textarea)(?:\s|>|$)/i.exec(line)?.[1];
  if (tag) return new RegExp(`</${tag}\\s*>`, "i");
  if (/^ {0,3}<!--/.test(line)) return /-->/;
  if (/^ {0,3}<\?/.test(line)) return /\?>/;
  if (/^ {0,3}<!\[CDATA\[/.test(line)) return /\]\]>/;
  if (/^ {0,3}<![A-Z]/.test(line)) return />/;
  if (blockTag.test(line) || completeTag.test(line)) return "blank";
  return undefined;
}

// Strip only the explicit container prefixes recognized on a nested fence's
// opening line. Missing quote markers or list-content indentation end opacity;
// an unclosed nested fence must not swallow a later top-level block.
function containerContent(line: string, containers: string[]): string | undefined {
  for (const container of containers) {
    if (container.trimStart().startsWith(">")) {
      const quote = /^ {0,3}>[ \t]?/.exec(line);
      if (!quote) return undefined;
      line = line.slice(quote[0].length);
    } else {
      if (!line.trim()) return ""; // Blank lines can continue a list.
      let required = 0;
      for (const character of container) required += character === "\t" ? 4 - required % 4 : 1;
      let columns = 0;
      let index = 0;
      while (index < line.length && columns < required && /[ \t]/.test(line[index])) {
        columns += line[index] === "\t" ? 4 - columns % 4 : 1;
        index++;
      }
      if (columns < required) return undefined;
      line = " ".repeat(columns - required) + line.slice(index);
    }
  }
  return line;
}

function transform(markdown: string, context: MarkdownTransformContext, theme: Theme, copies: CodeBlockCopies): string {
  // Thinking keeps Pi's native styling. Only interactive assistant/user Markdown
  // reaches this callback; no messages or provider/model context are modified.
  if (context.messageType === "assistant-thinking" || !markdown.includes("```") && !markdown.includes("~~~")) return markdown;
  const lines = markdown.split("\n");
  const highlight = panelHighlighter(theme);
  const output: string[] = [];
  let htmlEnd: RegExp | "blank" | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/\r$/, "");
    if (htmlEnd) {
      output.push(lines[i]);
      if (htmlEnd === "blank" ? !line.trim() : htmlEnd.test(line)) htmlEnd = undefined;
      continue;
    }
    // Fences inside raw HTML are literal, but URL/email autolinks are not HTML.
    const htmlEnding = htmlBlockEnd(line);
    if (htmlEnding) {
      if (htmlEnding === "blank" || !htmlEnding.test(line)) htmlEnd = htmlEnding;
      output.push(lines[i]);
      continue;
    }
    // Consume explicitly prefixed list/quote fences as opaque regions too, so
    // their indented closing marker cannot be mistaken for a new outer fence.
    // This is intentionally conservative, not a nested Markdown parser.
    const nested = /^((?:(?: {0,3}>[ \t]?)|(?: {0,3}(?:[-+*]|\d+[.)])[ \t]+))+)[ \t]*(`{3,}|~{3,})(.*)$/.exec(line);
    if (nested && !(nested[2][0] === "`" && nested[3].includes("`"))) {
      const containers = nested[1].match(/ {0,3}>[ \t]?| {0,3}(?:[-+*]|\d+[.)])[ \t]+/g) ?? [];
      const closing = new RegExp(`^ {0,3}${nested[2][0]}{${nested[2].length},}[ \\t]*$`);
      let end = i + 1;
      while (end < lines.length) {
        const content = containerContent(lines[end].replace(/\r$/, ""), containers);
        if (content === undefined) break;
        end++;
        if (closing.test(content)) break;
      }
      output.push(...lines.slice(i, end));
      i = end - 1;
      continue;
    }
    const opening = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(line);
    if (!opening || (opening[2][0] === "`" && opening[3].includes("`"))) {
      output.push(lines[i]);
      continue;
    }
    const marker = opening[2];
    const closing = new RegExp(`^ {0,3}${marker[0]}{${marker.length},}[ \\t]*$`);
    let end = i + 1;
    while (end < lines.length && !closing.test(lines[end].replace(/\r$/, ""))) end++;
    const info = opening[3].trim();
    const language = stripTerminalSequences(info.split(/\s+/)[0]).toLowerCase();
    // Assistant blocks use the first info word; user messages retain exactly
    // their existing explicit-plaintext-only panels. Mermaid stays native.
    const eligible = !opening[1] && i + 1 < lines.length &&
      (context.messageType === "user" ? isPlaintext(info) : language !== "mermaid");
    if (!eligible) {
      output.push(...lines.slice(i, Math.min(end + 1, lines.length)));
    } else {
      const body = lines.slice(i + 1, end).map(text => text.replace(/\r$/, ""));
      if (end === lines.length && body.at(-1) === "") body.pop();
      // Do not flash partial closing fence glyphs while they stream, including
      // legal closing indentation/trailing spaces. Final messages retain them.
      const last = body.at(-1);
      const partialClosing = new RegExp(`^ {0,3}${marker[0]}{1,${marker.length - 1}}[ \\t]*$`);
      if (context.isStreaming && end === lines.length && last && partialClosing.test(last)) body.pop();
      const canCopy = context.messageType === "assistant" && !context.isStreaming && end < lines.length;
      output.push("", panel(body, context.availableWidth, theme, language, highlight, canCopy ? copies : undefined), "");
    }
    i = end;
  }
  return output.join("\n");
}

/** Runtime-local Markdown panels and their optional fullscreen copy controls. */
export function registerTextPanels(pi: ExtensionAPI, enabled: boolean, write = copyToClipboard): CodeBlockCopies | undefined {
  if (!enabled) return;
  let ui: ExtensionUIContext | undefined;
  const copies = new CodeBlockCopies(write, () => ui);
  pi.on("session_start", (_event, ctx) => { ui = ctx.mode === "tui" ? ctx.ui : undefined; });
  pi.on("session_shutdown", () => { ui = undefined; });
  pi.registerMarkdownTransformer((markdown, context) => {
    // Read the current theme on each render, rather than capturing stale colors.
    return ui ? transform(markdown, context, ui.theme, copies) : markdown;
  });
  return copies;
}
