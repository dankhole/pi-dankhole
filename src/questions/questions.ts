import type { ExtensionAPI, ExtensionContext, SessionEntry, Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, Text, type TuiMouseEvent, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { questionPaint, questionPlain, questionStyle } from "./question-palette.ts";
import { createQuestionComponent, type QuestionAnswer, type QuestionUIResult, type QuestionView, sanitizeQuestionText } from "./question-ui.ts";
import { type ProseQuestionSource, QUESTION_CONTENT, questionListVisibility } from "./question-viewport.ts";

export const QUESTION_TOOL_NAME = "ask_user";
export const QUESTION_RESOLUTION_TOOL_NAME = "resolve_question";
// Receipts record text/source observed at our input hook, not raw keystrokes or delivery.
// Pi's UserMessage has no causal input identity; matching chat is corroboration, possibly echo.
const QUESTION_INPUT_ENTRY_TYPE = "compact-tools:question-input";
interface QuestionInputReceipt {
  version: 1;
  source: "interactive" | "rpc";
  text: string;
  pendingIds: number[];
}
interface QuestionResolution {
  actor: "agent";
  reason: string;
  toolCallId: string;
  evidence?: { inputEntryId: string; inputSource: "interactive" | "rpc"; chatEntryId: string; text: string };
}
export const QUESTION_ENTRY_TYPE = "compact-tools:question";
export const QUESTION_STATUS_KEY = "compact-tools:questions";
export const QUESTION_DELIVERY_STATUS_KEY = "compact-tools:question-delivery";

interface QuestionRecord extends QuestionView {
  version: 1;
  source: "tool" | "prose";
  status: "pending" | "answered" | "dismissed";
  toolCallId?: string;
  answer?: QuestionAnswer;
  delivery?: "tool" | "user";
  delivered?: boolean;
  continuation?: string;
  resolution?: QuestionResolution;
}
interface QuestionDetails {
  question?: QuestionRecord;
  status: "pending" | "answered" | "dismissed" | "unavailable" | "error";
  reason?: string;
}
interface ProseQuestion { id: number; question: string; options?: QuestionView["options"]; choices?: string[] }
interface LabeledAnswer { id: number; text: string }

const idIsValid = (id: unknown): id is number => Number.isSafeInteger(id) && Number(id) > 0 && Number(id) < Number.MAX_SAFE_INTEGER;
const safe = (value: unknown) => sanitizeQuestionText(typeof value === "string" ? value : "");
const textContent = (message: { content?: unknown }): string => typeof message.content === "string" ? message.content
  : Array.isArray(message.content) ? message.content.filter(block => block?.type === "text" && typeof block.text === "string").map(block => block.text).join("\n") : "";

/** Match only the complete explicit-answer input form; restoration uses the same ID spellings. */
function parseAnswerLabels(text: string): LabeledAnswer[] | undefined {
  const lines = text.trim().split(/\r?\n/).filter(line => line.trim());
  if (!lines.length) return;
  const answers: LabeledAnswer[] = [];
  for (const line of lines) {
    const match = /^Q([1-9]\d{0,14}):\s*(\S.*)$/.exec(line);
    if (!match || !idIsValid(Number(match[1]))) return;
    answers.push({ id: Number(match[1]), text: match[2] });
  }
  return answers;
}

/** The extension owns IDs; drop agent-supplied leading Qn labels so cards never read "Q5: Q5:". */
export function withoutQuestionLabels(text: string): string {
  const label = /^(?:\*\*)?Q[1-9]\d{0,14}(?:\*\*)?\s*:(?:\*\*)?\s*(\S[\s\S]*)$/;
  let question = text.trim();
  let match = label.exec(question);
  while (match) {
    question = match[1].trim();
    match = label.exec(question);
  }
  return question;
}

/** Only complete, contiguous A/B/... or 1/2/... groups; never infer choices from wording. */
function proseChoices(lines: string[], start: number): Pick<ProseQuestion, "options" | "choices"> {
  if (lines[start]?.trim() === "") start++;
  const choices: string[] = [], options: QuestionView["options"] = [];
  let kind: "letter" | "number" | undefined;
  let layout: string | undefined;
  for (let index = start; index < lines.length && lines[index].trim(); index++) {
    const line = lines[index];
    // Inline emphasis belongs to the source. Ignore its markers only to recognize the label.
    const parts = /^( {0,3})([-+*] +)?(\S.*)$/.exec(line);
    const label = parts?.[3];
    if (!parts) return {};
    const currentLayout = `${parts[1]}${parts[2]?.trim() ?? ""}`;
    layout ??= currentLayout;
    if (currentLayout !== layout) return {};
    const match = label && /^([A-Z]|[1-9]\d?)(?:\s*\([^()\n]+\))?\s*[:.)]\s+\S/.exec(label.replace(/\*\*|__/g, ""));
    if (!match) return {}; // Wrapped/nested/otherwise ambiguous lists stay custom-only.
    const currentKind: "letter" | "number" = /^[A-Z]$/.test(match[1]) ? "letter" : "number";
    kind ??= currentKind;
    const ordinal = currentKind === "letter" ? match[1].charCodeAt(0) - 64 : Number(match[1]);
    if (currentKind !== kind || ordinal !== options.length + 1 || options.length === 12) return {};
    choices.push(line);
    options.push({ label: safe(label).trim() });
  }
  return options.length >= 2 ? { options, choices } : {};
}

/** Intentionally conservative: only standalone labels in assistant text, never thinking or tool output. */
export function parseProseQuestions(text: string): ProseQuestion[] {
  const questions: ProseQuestion[] = [];
  const lines = text.split(/\r?\n/);
  let fence: { character: string; length: number } | undefined;
  let example = false;
  for (const [index, line] of lines.entries()) {
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = { character: marker[0], length: marker.length };
      else if (fence.character === marker[0] && marker.length >= fence.length && /^\s*(?:`+|~+)\s*$/.test(line)) fence = undefined;
      continue;
    }
    if (fence) continue;
    if (!line.trim()) { example = false; continue; }
    if (/^\s*(?:#{1,6}\s*)?(?:for example|example|sample|quoted example)\b.*[:：]\s*$/i.test(line)) { example = true; continue; }
    if (example || /^(?:\s{4}|\t|\s*>)/.test(line)) continue;
    const match = /^\s{0,3}(?:\*\*)?Q([1-9]\d{0,14})(?:\*\*)?\s*:(?:\*\*)?\s+(.+?)\s*$/.exec(line);
    if (!match || !idIsValid(Number(match[1]))) continue;
    const question = safe(match[2]).trim();
    if (question) questions.push({ id: Number(match[1]), question, ...proseChoices(lines, index + 1) });
  }
  return questions;
}

function readRecord(value: unknown): QuestionRecord | undefined {
  if (!value || typeof value !== "object") return;
  const record = value as QuestionRecord;
  if (record.version !== 1 || !idIsValid(record.id) || typeof record.question !== "string"
    || !Array.isArray(record.options) || record.options.length > 12
    || record.options.some(option => !option || typeof option.label !== "string" || (option.description !== undefined && typeof option.description !== "string"))
    || (record.rationale !== undefined && typeof record.rationale !== "string")
    || (record.delivered !== undefined && typeof record.delivered !== "boolean")
    || (record.continuation !== undefined && typeof record.continuation !== "string")
    || !["tool", "prose"].includes(record.source) || !["pending", "answered", "dismissed"].includes(record.status)) return;
  if (record.resolution !== undefined) {
    const resolution = record.resolution;
    if (!resolution || resolution.actor !== "agent" || typeof resolution.reason !== "string" || !resolution.reason.trim()
      || typeof resolution.toolCallId !== "string" || record.status === "pending") return;
    const evidence = resolution.evidence;
    if (record.status === "dismissed" ? evidence !== undefined : (!evidence || typeof evidence.chatEntryId !== "string"
      || typeof evidence.inputEntryId !== "string" || !["interactive", "rpc"].includes(evidence.inputSource)
      || typeof evidence.text !== "string" || !evidence.text.trim() || record.answer?.text !== evidence.text
      || record.delivery !== "user" || record.continuation !== undefined)) return;
  }
  if (record.status === "dismissed" && (record.answer !== undefined || record.delivery !== undefined || record.delivered !== undefined || record.continuation !== undefined)) return;
  if (record.recommended !== undefined && (!Number.isInteger(record.recommended) || record.recommended < 0 || record.recommended >= record.options.length)) return;
  if (record.status === "answered" && (!record.answer || typeof record.answer.text !== "string" || !record.answer.text.trim()
    || !["tool", "user"].includes(record.delivery ?? "")
    || (record.answer.optionIndex !== undefined && (!Number.isInteger(record.answer.optionIndex) || !record.options[record.answer.optionIndex])))) return;
  return structuredClone(record);
}

type AnswerEvidence = NonNullable<QuestionResolution["evidence"]>;

/** One immutable branch snapshot; no evidence or ancestry is cached across operations. */
function indexEvidence(branch: readonly SessionEntry[], recordFor: (entry: SessionEntry) => QuestionRecord | undefined) {
  type Receipt = { id: string; position: number; source: QuestionInputReceipt["source"]; text: string; pending: Set<number> };
  const pending = new Map<number, boolean>();
  const positions = new Map<string, number>();
  const receipts = new Map<string, Receipt>();
  const firstReceipts = new Map<number, Map<string, Receipt>>();
  const chats = new Map<string, { id: string; position: number }[]>();
  const chatText = new Map<string, string>();
  for (const [position, entry] of branch.entries()) {
    positions.set(entry.id, position);
    if (entry.type === "custom" && entry.customType === QUESTION_ENTRY_TYPE) {
      const record = recordFor(entry);
      if (record) pending.set(record.id, record.status === "pending");
    } else if (entry.type === "message" && entry.message.role === "assistant") {
      for (const question of parseProseQuestions(textContent(entry.message))) if (!pending.has(question.id)) pending.set(question.id, true);
    } else if (entry.type === "custom" && entry.customType === QUESTION_INPUT_ENTRY_TYPE) {
      const receipt = entry.data as QuestionInputReceipt | undefined;
      if (receipt?.version !== 1 || !["interactive", "rpc"].includes(receipt.source)
        || typeof receipt.text !== "string" || !Array.isArray(receipt.pendingIds)) continue;
      const observed = new Set<number>(receipt.pendingIds.filter(id => pending.get(id) === true));
      const indexed: Receipt = { id: entry.id, position, source: receipt.source, text: receipt.text, pending: observed };
      receipts.set(entry.id, indexed);
      for (const id of observed) {
        let byText = firstReceipts.get(id);
        if (!byText) { byText = new Map(); firstReceipts.set(id, byText); }
        if (!byText.has(receipt.text)) byText.set(receipt.text, indexed);
      }
    } else if (entry.type === "message" && entry.message.role === "user") {
      const text = textContent(entry.message);
      let matches = chats.get(text);
      if (!matches) { matches = []; chats.set(text, matches); }
      matches.push({ id: entry.id, position });
      chatText.set(entry.id, text);
    }
  }
  return (id: number, text: string, expected?: AnswerEvidence, beforeEntryId?: string): AnswerEvidence | undefined => {
    const before = beforeEntryId === undefined ? branch.length : positions.get(beforeEntryId);
    if (before === undefined) return;
    const receipt = expected ? receipts.get(expected.inputEntryId) : firstReceipts.get(id)?.get(text);
    if (!receipt?.pending.has(id) || receipt.text !== text || receipt.position >= before
      || (expected && receipt.source !== expected.inputSource)) return;
    if (expected) {
      const position = positions.get(expected.chatEntryId);
      if (position === undefined || position <= receipt.position || position >= before || chatText.get(expected.chatEntryId) !== text) return;
      return { inputEntryId: receipt.id, inputSource: receipt.source, chatEntryId: expected.chatEntryId, text };
    }
    const matches = chats.get(text) ?? [];
    // Find the first corroborating chat AFTER the first eligible receipt, not a later echo.
    let low = 0, high = matches.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (matches[middle].position <= receipt.position) low = middle + 1;
      else high = middle;
    }
    const chat = matches[low];
    if (chat && chat.position < before) return { inputEntryId: receipt.id, inputSource: receipt.source, chatEntryId: chat.id, text };
  };
}

function questionLines(question: QuestionView): string[] {
  return [
    `Q${question.id}: ${safe(question.question)}`,
    ...question.options.flatMap((option, index) => ["", `  ${index + 1}. ${safe(option.label)}${index === question.recommended ? " (Recommended)" : ""}${option.description ? ` — ${safe(option.description)}` : ""}`]),
    ...(question.recommended !== undefined && question.rationale ? ["", `  Recommendation rationale: ${safe(question.rationale)}`] : question.options.length ? [""] : []),
  ];
}

class QuestionTranscript extends Text {
  private lastWidth = 0;
  private lastHeight = 0;
  private cached?: { width: number; revision: unknown; appearance: Theme["appearance"]; mode: ReturnType<Theme["getColorMode"]>;
    plain: boolean; colors: Theme["colors"]; lines: string[] };
  private cachedContent?: { width: number; revision: unknown; value: { identity: object; rows: number[] } | undefined };
  constructor(private readonly currentText: () => { text: string; bufferAfterText?: string }, private readonly paint: (line: string, separator?: boolean) => string,
    private readonly theme: Theme, private readonly revision: () => unknown, private readonly buffers: "top" | "both",
    private readonly open?: () => boolean, private readonly content?: (width: number) => { identity: object; rows: number[] } | undefined) { super("", 0, 0); }
  invalidate(): void { super.invalidate(); this.cached = undefined; this.cachedContent = undefined; }
  [QUESTION_CONTENT](width: number) {
    // Metadata proves visibility only while our own renderer still paints it.
    if (this.render !== QuestionTranscript.prototype.render) return undefined;
    const revision = this.revision();
    if (this.cachedContent?.width !== width || this.cachedContent.revision !== revision) {
      this.cachedContent = { width, revision, value: this.content?.(width) };
    }
    return this.cachedContent.value;
  }
  handleMouse(event: TuiMouseEvent) {
    if (event.type !== "click" || event.button !== "left" || event.x < 0 || event.x >= this.lastWidth
      || event.y < 0 || event.y >= this.lastHeight || !this.open?.()) return;
    return { handled: true, render: true };
  }
  render(width: number): string[] {
    this.lastWidth = width;
    const revision = this.revision();
    const appearance = this.theme.appearance, mode = this.theme.getColorMode(), plain = questionPlain(), colors = this.theme.colors;
    if (this.cached?.width === width && this.cached.revision === revision && this.cached.appearance === appearance
      && this.cached.mode === mode && this.cached.plain === plain && this.cached.colors === colors) {
      this.lastHeight = this.cached.lines.length;
      return this.cached.lines;
    }
    this.lastHeight = 0;
    if (width <= 0) return [];
    const { text, bufferAfterText } = this.currentText();
    this.setText(text);
    // Text may emit a two-column grapheme into a one-column wrap. The self-rendered shell avoids
    // native Box padding overflow and this final clamp preserves the component width contract.
    const lines = super.render(width).map(line => {
      const content = truncateToWidth(line, width, "", true);
      if (!stripTerminalSequences(content).trim()) return !plain ? this.paint(" ".repeat(width), true) : "";
      return plain ? stripTerminalSequences(content) : this.paint(content);
    });
    // Keep the question's own bottom buffer light, before the darker separators
    // between content groups. Match Text's tab normalization when measuring wrapping.
    const buffer = this.paint(" ".repeat(width));
    if (bufferAfterText !== undefined) {
      const row = wrapTextWithAnsi(bufferAfterText.replace(/\t/g, "   "), width).length;
      lines.splice(row, 0, plain ? "" : buffer);
    }
    // Outer buffers retain the card fill. Native tool/editor spacing is untouched.
    const painted = this.buffers === "both" ? [buffer, ...lines, buffer] : [buffer, ...lines];
    this.lastHeight = painted.length;
    this.cached = { width, revision, appearance, mode, plain, colors, lines: painted };
    return painted;
  }
}

function answerMessage(record: QuestionRecord): string {
  // A user-message continuation, not a command/template. Include the exact scope of the question.
  return `Answer to Q${record.id}\nQuestion: ${record.question}\n${record.answer?.optionIndex !== undefined ? `Selected option: ${record.answer.optionIndex + 1}\n` : ""}User answer: ${record.answer!.text}`;
}

const resolutionParameters = Type.Object({
  question_id: Type.Integer({ minimum: 1, description: "One existing pending Q-number; never reassign a resolved ID." }),
  resolution: Type.Union([Type.Literal("answered"), Type.Literal("dismissed")]),
  reason: Type.String({ minLength: 1, maxLength: 2000, description: "Why the reply answers this question, or why the question is obsolete." }),
  user_message: Type.Optional(Type.Union([Type.String(), Type.Null()], {
    description: "For answered, provide the exact full user reply observed while the question was pending and present in this branch's chat. For dismissed, omit this field or use null; any supplied text is ignored.",
  })),
});

const parameters = Type.Object({
  question: Type.String({ minLength: 1, maxLength: 6000, description: "One question, without an ID. The extension allocates its sequential Q-number." }),
  options: Type.Optional(Type.Array(Type.Object({
    label: Type.String({ minLength: 1, maxLength: 160 }),
    description: Type.Optional(Type.String({ maxLength: 1200 })),
  }), { maxItems: 12, description: "Real choices only. For yes/no questions, supply Yes and No options. Omit only for genuinely open-ended questions; custom text is always available." })),
  recommended_option: Type.Optional(Type.Integer({ minimum: 1, maximum: 12, description: "1-based index of the recommended option. Never a default answer or automatic approval." })),
  rationale: Type.Optional(Type.String({ maxLength: 2000, description: "Why that option is recommended; requires recommended_option." })),
  question_id: Type.Optional(Type.Union([Type.Null(), Type.Integer({ minimum: 1 })], {
    description: "For a NEW question, use null or omit this field; the tool assigns the ID. Supply a number only to reuse a known pending question with the same wording and options. Never guess a number.",
  })),
});

/** Explicit question input; unlike the compact renderer this intentionally adds model/user interaction. */
export function registerQuestions(pi: ExtensionAPI, enabled: boolean): void {
  if (!enabled) return;
  let records = new Map<number, QuestionRecord>();
  const toolRecords = new Map<string, QuestionRecord>();
  const continuations = new Map<string, Set<number>>();
  const optionScopes = new WeakMap<QuestionView["options"], string>();
  const optionsKey = (options: QuestionView["options"]) => {
    let key = optionScopes.get(options);
    if (key === undefined) { key = JSON.stringify(options); optionScopes.set(options, key); }
    return key;
  };
  const changedCalls = new Set<string>();
  const changedQuestions = new Set<number>();
  let stateVersion = 0;
  let attentionVersion = -1;
  let cachedAttention: QuestionRecord[] = [];
  let publishedPending: QuestionRecord[] | undefined;
  let publishedDelivery: string | undefined;
  const setRecord = (record: QuestionRecord) => {
    const previous = records.get(record.id);
    if (previous === record) return;
    if (previous?.toolCallId) { toolRecords.delete(previous.toolCallId); changedCalls.add(previous.toolCallId); }
    if (previous?.continuation !== undefined) {
      const ids = continuations.get(previous.continuation);
      ids?.delete(previous.id);
      if (!ids?.size) continuations.delete(previous.continuation);
    }
    records.set(record.id, record);
    changedQuestions.add(record.id);
    if (record.toolCallId) { toolRecords.set(record.toolCallId, record); changedCalls.add(record.toolCallId); }
    if (record.status === "answered" && !record.delivered && record.delivery === "user" && record.continuation !== undefined) {
      let ids = continuations.get(record.continuation);
      if (!ids) { ids = new Set(); continuations.set(record.continuation, ids); }
      ids.add(record.id);
    }
    stateVersion++;
  };
  let nextId = 1;
  let rejectedReuse = false;
  let generation = 0;
  let currentContext: ExtensionContext | undefined;
  let sessionId: string | undefined;
  let active: { id: number; close: (result: QuestionUIResult) => void } | undefined;
  let retryConfirmation: { id: number } | undefined;
  let listExpanded = true;
  let listOffset = 0;
  // Native tool components cache their layout. Invalidate their public renderer
  // contexts when status changes; never mutate old results or append UI messages.
  const transcriptInvalidators = new Map<string, () => void>();
  // A re-ask can leave several native cards for one question ID on the current branch.
  const questionCalls = new Map<number, Set<string>>();
  const retireTranscript = () => { transcriptInvalidators.clear(); questionCalls.clear(); };
  const viewportDisposers = new Set<() => void>();
  const disposeViewports = () => { for (const dispose of viewportDisposers) dispose(); };

  const persist = (record: QuestionRecord) => {
    pi.appendEntry(QUESTION_ENTRY_TYPE, structuredClone(record));
    setRecord(record);
  };
  const attention = () => {
    if (attentionVersion !== stateVersion) {
      cachedAttention = [...records.values()].filter(record => record.status === "pending" || (record.status === "answered" && !record.delivered));
      attentionVersion = stateVersion;
    }
    return cachedAttention;
  };
  const liveQuestion = (snapshot: QuestionRecord | undefined, renderedSession: string | undefined) => {
    const live = snapshot && renderedSession === sessionId ? records.get(snapshot.id) : undefined;
    return live && live.source === snapshot?.source && live.toolCallId === snapshot.toolCallId
      && live.question === snapshot.question && optionsKey(live.options) === optionsKey(snapshot.options) ? live : undefined;
  };
  const openCard = (snapshot: QuestionRecord | undefined, renderedSession: string | undefined) => {
    const live = liveQuestion(snapshot, renderedSession);
    const ctx = currentContext;
    if (!ctx || ctx.sessionManager.getSessionId() !== renderedSession || live?.status !== "pending") return false;
    void answerQuestion(`Q${live.id}`, ctx).catch(() => ctx.ui.notify(`Q${live.id}: unable to open. Use /q.`, "warning"));
    return true;
  };
  const refresh = () => {
    const calls = new Set(changedCalls);
    for (const id of changedQuestions) for (const call of questionCalls.get(id) ?? []) calls.add(call);
    changedCalls.clear();
    changedQuestions.clear();
    const ctx = currentContext;
    if (ctx?.mode !== "tui" || !ctx.hasUI) return;
    for (const call of calls) transcriptInvalidators.get(call)?.();
    const waiting = attention();
    const pending = waiting.filter(record => record.status === "pending");
    const saved = waiting.filter(record => record.status === "answered");
    // Pi already displays its native steering queue. Busy/queued is not a failed send;
    // expose recovery only once idle, without claiming absence from the queue proves failure.
    const waitingForDelivery = saved.length > 0 && (!ctx.isIdle() || ctx.hasPendingMessages());
    const delivery = saved.length && !waitingForDelivery ? `${saved.length} saved answer${saved.length === 1 ? "" : "s"} · delivery unconfirmed · /q Q${saved[0].id} retry` : undefined;
    if (delivery !== publishedDelivery) { ctx.ui.setStatus(QUESTION_DELIVERY_STATUS_KEY, delivery); publishedDelivery = delivery; }
    if (publishedPending?.length === pending.length && pending.every((record, index) => record === publishedPending![index])) return;
    disposeViewports();
    publishedPending = pending;
    const stamp = generation;
    ctx.ui.setWidget(QUESTION_STATUS_KEY, pending.length ? (tui, theme) => {
      let proseLeaf: string | null | undefined;
      let proseSources: ProseQuestionSource[] | undefined;
      const pendingProse = new Map(pending.filter(record => record.source === "prose").map(record => [record.id, record]));
      const shouldShow = questionListVisibility(tui, pending, () => {
        if (!sameGeneration(stamp) || !pendingProse.size
          || typeof ctx.sessionManager.buildContextEntries !== "function") return;
        const leaf = ctx.sessionManager.getLeafId();
        if (leaf === proseLeaf && proseSources) return proseSources;
        proseLeaf = leaf;
        const seen = new Set<number>();
        proseSources = ctx.sessionManager.buildContextEntries().flatMap(entry => {
          if (entry.type !== "message" || entry.message.role !== "assistant") return [];
          const questions = parseProseQuestions(textContent(entry.message)).flatMap(question => {
            const record = pendingProse.get(question.id);
            if (!record || record.question !== question.question || seen.has(record.id)
              || optionsKey(record.options) !== optionsKey(question.options ?? [])) return [];
            seen.add(record.id);
            return [{ identity: record, id: record.id, question: record.question, ...(question.choices ? { choices: question.choices } : {}) }];
          });
          return questions.length ? [{ message: entry.message, questions }] : [];
        });
        return proseSources;
      }, (identity, message) => {
        const record = pending.find(record => record === identity);
        if (!record || !sameGeneration(stamp) || records.get(record.id) !== record || record.status !== "pending"
          || ctx.sessionManager.getSessionId() !== sessionId || !ctx.sessionManager.buildContextEntries().some(entry =>
            entry.type === "message" && entry.message === message)) return false;
        return openCard(record, sessionId);
      }, () => ctx.ui.theme);
      let disposed = false;
      const dispose = () => { disposed = true; shouldShow.dispose(); viewportDisposers.delete(dispose); };
      viewportDisposers.add(dispose);
      let lastWidth = 0;
      let lastHeight = 0;
      let headerRow = -1;
      let targets: (QuestionRecord | undefined)[] = [];
      let maxOffset = 0;
      let wrappedWidth = 0;
      let body: { text: string; record?: QuestionRecord }[] = [];
      return {
        dispose,
        invalidate() {},
        render(width) {
          lastWidth = width;
          targets = [];
          lastHeight = 0;
          headerRow = -1;
          if (disposed || !sameGeneration(stamp) || publishedPending !== pending || width <= 0 || !shouldShow(width)) return [];
          const header = questionStyle(theme, truncateToWidth(`${listExpanded ? "▾" : "▸"} Questions · ${pending.length} pending`, width, "", true), "questionText", "question", { bold: true });
          if (!listExpanded) {
            headerRow = 0;
            lastHeight = 1;
            return [questionPlain() ? stripTerminalSequences(header) : header];
          }
          const buffer = questionPlain() ? "" : questionPaint(theme, " ".repeat(width), "question");
          const separator = questionPlain() ? "" : questionPaint(theme, " ".repeat(width), "questionSeparator");
          const budget = Math.max(4, Math.min(16, (tui.terminal?.rows ?? 24) - 5));
          const lines = budget > 4 ? [buffer, header, buffer] : [buffer, header];
          headerRow = 1;
          if (wrappedWidth !== width) {
            wrappedWidth = width;
            body = [];
            const indent = width >= 12 ? "  " : "";
            for (const record of pending) {
              if (body.length) body.push({ text: "" }); // Separation is not a click target.
              for (const line of wrapTextWithAnsi(`Q${record.id}: ${safe(record.question).replace(/\n/g, " ")}`, width - indent.length)) {
                body.push({ text: indent + line, record });
              }
            }
          }
          // Keep the bounded list and hint clear of ordinary input/footer controls.
          const available = budget - lines.length - 1; // Reserve the bottom buffer, even on tiny screens.
          const overflow = body.length > available;
          const hint = overflow && available > 1;
          const capacity = available - (hint ? 1 : 0);
          maxOffset = Math.max(0, body.length - capacity);
          listOffset = Math.max(0, Math.min(listOffset, maxOffset));
          for (const row of body.slice(listOffset, listOffset + capacity)) {
            targets[lines.length] = row.record;
            lines.push(row.record ? questionStyle(theme, truncateToWidth(row.text, width, "", true), "text", "question")
              : separator);
          }
          if (hint) lines.push(questionStyle(theme, truncateToWidth(`  Rows ${listOffset + 1}–${Math.min(body.length, listOffset + capacity)}/${body.length} · wheel to scroll`, width), "muted"));
          lines.push(buffer); // Buffer rows are never question click targets.
          lastHeight = lines.length;
          // Width helpers can add reset sequences even to otherwise plain text.
          return questionPlain() ? lines.map(stripTerminalSequences) : lines;
        },
        handleMouse(event) {
          if (disposed || !sameGeneration(stamp) || publishedPending !== pending || ctx.sessionManager.getSessionId() !== sessionId
            || event.x < 0 || event.x >= lastWidth || event.y < 0 || event.y >= lastHeight) return;
          if (listExpanded && event.type === "wheel" && event.wheelDelta) {
            listOffset = Math.max(0, Math.min(maxOffset, listOffset + Math.sign(event.wheelDelta)));
            tui.requestRender();
            return { handled: true, render: true };
          }
          if (event.type !== "click" || event.button !== "left") return;
          if (event.y === headerRow) {
            listExpanded = !listExpanded;
            // Retire the old geometry immediately, before the requested render runs.
            targets = [];
            lastHeight = 0;
            tui.requestRender();
            return { handled: true, render: true };
          }
          const record = listExpanded ? targets[event.y] : undefined;
          // No editor replacement or draft mutation: only a live question opens an overlay.
          if (record && records.get(record.id) === record && openCard(record, sessionId)) return { handled: true, render: true };
        },
      };
    } : undefined, { placement: "aboveEditor" });
  };
  const clearUI = () => {
    generation++;
    rejectedReuse = false;
    disposeViewports();
    retireTranscript();
    changedCalls.clear();
    changedQuestions.clear();
    publishedPending = undefined;
    publishedDelivery = undefined;
    listExpanded = true;
    listOffset = 0;
    active?.close({ kind: "defer" });
    active = undefined;
    retryConfirmation = undefined;
    if (currentContext?.mode === "tui" && currentContext.hasUI) {
      currentContext.ui.setStatus(QUESTION_STATUS_KEY, undefined);
      currentContext.ui.setStatus(QUESTION_DELIVERY_STATUS_KEY, undefined);
      currentContext.ui.setWidget(QUESTION_STATUS_KEY, undefined);
    }
    currentContext = undefined;
  };
  const reserve = (id: number) => { nextId = Math.max(nextId, id + 1); };
  const captureProse = (text: string, write: boolean) => {
    for (const question of parseProseQuestions(text)) {
      reserve(question.id);
      // A repeated prose label cannot replace an answered question or silently change its scope.
      if (records.has(question.id)) continue;
      const record: QuestionRecord = { id: question.id, question: question.question, options: question.options ?? [], version: 1, source: "prose", status: "pending" };
      if (write) { listOffset = 0; persist(record); } else setRecord(record);
    }
  };
  // message_end precedes the host's appendMessage. Confirmation is intentionally memory-only;
  // restoration derives it again from actual durable messages, never a delivered=true snapshot.
  const confirmMessage = (message: any) => {
    const details = message.role === "toolResult" && message.toolName === QUESTION_TOOL_NAME ? message.details as QuestionDetails | undefined : undefined;
    const resultRecord = details?.status === "answered" ? readRecord(details.question) : undefined;
    if (resultRecord?.status === "answered") {
      reserve(resultRecord.id);
      const existing = records.get(resultRecord.id);
      if (existing?.status !== "dismissed" && (!existing || existing.question === resultRecord.question)) {
        // An already-confirmed answer is final. In particular, rescanning an older tool result
        // must neither append another full snapshot nor replace a later confirmed continuation.
        if (existing?.status !== "answered" || !existing.delivered) {
          const confirmed = { ...resultRecord, delivered: true };
          setRecord(confirmed);
        }
      }
    }
    if (message.role !== "user") return;
    const text = textContent(message);
    for (const id of [...(continuations.get(text) ?? [])]) {
      const record = records.get(id)!;
      setRecord({ ...record, delivered: true });
    }
  };
  // The durable native-input receipt is the authoritative observed-text anchor. A later
  // matching user-role chat entry corroborates visibility ONLY: it can be an extension echo.
  // No public causal ID proves raw authorship, original delivery, semantic relevance or intent.
  const evidenceFor = (ctx: ExtensionContext, id: number, text: string) => indexEvidence(ctx.sessionManager.getBranch(),
    entry => entry.type === "custom" && entry.customType === QUESTION_ENTRY_TYPE ? readRecord(entry.data) : undefined)(id, text);
  const restore = (ctx: ExtensionContext) => {
    clearUI();
    currentContext = ctx;
    sessionId = ctx.sessionManager.getSessionId();
    records = new Map();
    toolRecords.clear();
    continuations.clear();
    cachedAttention = [];
    attentionVersion = -1;
    nextId = 1;
    const branch = ctx.sessionManager.getBranch();
    const snapshots = new Map<SessionEntry, QuestionRecord | undefined>();
    const recordFor = (entry: SessionEntry) => {
      if (!snapshots.has(entry)) snapshots.set(entry, entry.type === "custom" && entry.customType === QUESTION_ENTRY_TYPE ? readRecord(entry.data) : undefined);
      return snapshots.get(entry);
    };
    const evidenceForSnapshot = indexEvidence(branch, recordFor);
    const manualDismissed = new Map<number, QuestionRecord>();
    // Allocation and explicit USER dismissal consult the full session. Agent decisions that
    // a question is obsolete are branch-local: another branch may still need that answer.
    for (const entry of ctx.sessionManager.getEntries()) {
      if (entry.type === "custom" && entry.customType === QUESTION_ENTRY_TYPE) {
        const record = recordFor(entry);
        if (record) {
          reserve(record.id);
          if (record.status === "dismissed" && !record.resolution) manualDismissed.set(record.id, record);
        }
      } else if (entry.type === "message") {
        if (entry.message.role === "assistant" || entry.message.role === "user") {
          const text = textContent(entry.message);
          for (const question of parseProseQuestions(text)) reserve(question.id);
          if (entry.message.role === "user") for (const answer of parseAnswerLabels(text) ?? []) reserve(answer.id);
        } else if (entry.message.role === "toolResult" && entry.message.toolName === QUESTION_TOOL_NAME) {
          const record = readRecord((entry.message.details as QuestionDetails | undefined)?.question);
          if (record) reserve(record.id);
        }
      }
    }
    for (const entry of branch) {
      if (entry.type === "custom" && entry.customType === QUESTION_ENTRY_TYPE) {
        const record = recordFor(entry);
        // Agent-recorded answers can never enter resend/retry recovery. delivered=true means
        // handled/no-resend here, NOT confirmation that the original input caused a chat turn.
        // Validate the exact receipt/chat IDs and their chronology, never the latest text match.
        const evidence = record?.resolution?.evidence;
        if (evidence && !evidenceForSnapshot(record.id, evidence.text, evidence, entry.id)) continue;
        if (record) setRecord(record.status === "answered" ? { ...record, delivered: Boolean(evidence) } : record);
      } else if (entry.type === "message") {
        if (entry.message.role === "assistant") captureProse(textContent(entry.message), false);
        confirmMessage(entry.message);
      }
    }
    // Old prose snapshots had no choices. Recover only a unique exact assistant source,
    // never a later repeated label or a question whose saved options already define its scope.
    const legacy = new Map([...records.values()].filter(record => record.source === "prose"
      && record.status === "pending" && !record.options.length).map(record => [record.id, record]));
    if (legacy.size) {
      const proseSources = new Map<number, { question: ProseQuestion; position: number; snapshotStart: number }[]>();
      const legacySnapshots = new Map<number, { first: number; compatible: boolean }>();
      for (const [position, entry] of branch.entries()) {
        const snapshot = recordFor(entry);
        if (snapshot && legacy.has(snapshot.id)) {
          const previous = legacySnapshots.get(snapshot.id);
          legacySnapshots.set(snapshot.id, { first: previous?.first ?? position, compatible: previous?.compatible !== false
            && snapshot.source === "prose" && snapshot.status === "pending" && !snapshot.options.length
            && snapshot.question === legacy.get(snapshot.id)!.question });
        }
        if (entry.type !== "message" || entry.message.role !== "assistant") continue;
        const questions = parseProseQuestions(textContent(entry.message));
        const sourceQuestions = new Map(questions.map(question => [question.id, question.question]));
        // message_end saves sibling snapshots just before their assistant message. Scan
        // that contiguous run once per source, not the whole branch per legacy question.
        let snapshotStart = position;
        while (snapshotStart > 0) {
          const sibling = recordFor(branch[snapshotStart - 1]);
          if (sibling?.source !== "prose" || sibling.status !== "pending"
            || sourceQuestions.get(sibling.id) !== sibling.question) break;
          snapshotStart--;
        }
        for (const question of questions) {
          if (!legacy.has(question.id)) continue;
          const sources = proseSources.get(question.id) ?? [];
          sources.push({ question, position, snapshotStart });
          proseSources.set(question.id, sources);
        }
      }
      for (const record of legacy.values()) {
        const sources = proseSources.get(record.id), snapshots = legacySnapshots.get(record.id);
        if (sources?.length !== 1 || !snapshots?.compatible) continue;
        const source = sources[0];
        if (source.question.question !== record.question || !source.question.options
          || (snapshots.first < source.position && snapshots.first < source.snapshotStart)) continue;
        setRecord({ ...record, options: source.question.options });
      }
    }
    // A confirmation can precede the final custom snapshot (e.g. input hooks). Reconcile a second
    // time after snapshots so a stale delivery=false snapshot cannot resurrect a delivered answer.
    for (const entry of branch) if (entry.type === "message") confirmMessage(entry.message);
    for (const [id, dismissal] of manualDismissed) {
      const record = records.get(id);
      // A manual user dismissal on another branch suppresses pending UI, not an explicit
      // saved answer already given here. Agent dismissals are restored only from this branch.
      if (record?.status === "pending" && record.question === dismissal.question) setRecord(dismissal);
    }
    refresh();
  };
  const ensureContext = (ctx: ExtensionContext) => {
    if (!currentContext || sessionId !== ctx.sessionManager.getSessionId()) restore(ctx);
  };
  const sameGeneration = (stamp: number) => stamp === generation && currentContext !== undefined;

  const show = async (record: QuestionRecord, ctx: ExtensionContext, signal?: AbortSignal): Promise<QuestionUIResult> => {
    if (active || signal?.aborted) return { kind: "defer" };
    let doneUI: ((result: QuestionUIResult) => void) | undefined;
    let outcome: QuestionUIResult | undefined;
    let resolveOutcome!: (result: QuestionUIResult) => void;
    const result = new Promise<QuestionUIResult>(resolve => { resolveOutcome = resolve; });
    const close = (value: QuestionUIResult) => {
      if (outcome) return;
      outcome = value;
      doneUI?.(value);
      resolveOutcome(value);
    };
    active = { id: record.id, close };
    const onAbort = () => close({ kind: "defer" });
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const dialog = ctx.ui.custom<QuestionUIResult>((tui, theme, keybindings, done) => {
        doneUI = done;
        const component = createQuestionComponent(record, theme, keybindings, close, () => tui.requestRender(), () => tui.terminal.rows);
        if (outcome) done(outcome);
        return component;
      }, { overlay: true, overlayOptions: { anchor: "center", width: "90%", margin: 1 } });
      // Observe both fulfillment/rejection even if lifecycle cancellation wins first.
      Promise.resolve(dialog).then(value => close(value?.kind === "answer" || value?.kind === "dismiss" ? value : { kind: "defer" }), () => close({ kind: "defer" }));
      return await result;
    } catch {
      close({ kind: "defer" });
      return await result;
    } finally {
      signal?.removeEventListener("abort", onAbort);
      if (active?.close === close) active = undefined;
    }
  };

  const resultFor = (record: QuestionRecord | undefined, status: QuestionDetails["status"], reason?: string, terminate = status === "unavailable") => ({
    content: [{ type: "text" as const, text: status === "answered" && record
      ? `Q${record.id} answered by the user: ${record.answer!.text}${record.answer?.optionIndex !== undefined ? `\nSelected option ${record.answer.optionIndex + 1}.` : ""}`
      : `${record ? `Q${record.id}: ` : ""}${reason ?? "Pending. No answer or approval was given. Click Questions or use /q to answer."}` }],
    details: { status, question: record ? structuredClone(record) : undefined, reason } as QuestionDetails,
    // A pending question does not end the run: the agent continues independent work and its
    // response, and the submitted answer steers a later safe turn. Pi stops only if every
    // result in the current batch requests termination; this is not an authorization gate.
    ...(terminate ? { terminate: true } : {}),
    ...(status === "error" ? { isError: true } : {}),
  });

  pi.on("session_start", (_event, ctx) => restore(ctx));
  pi.on("session_tree", (_event, ctx) => restore(ctx));
  // Compaction rebuilds native transcript components; callbacks belong to that old tree.
  pi.on("session_compact", retireTranscript);
  pi.on("session_shutdown", () => {
    clearUI(); records.clear(); toolRecords.clear(); continuations.clear(); cachedAttention = []; attentionVersion = -1; sessionId = undefined;
  });
  pi.on("message_end", (event, ctx) => {
    ensureContext(ctx);
    if (event.message.role === "user") rejectedReuse = false;
    if (event.message.role === "assistant") captureProse(textContent(event.message), true);
    confirmMessage(event.message);
    refresh();
  });
  pi.on("input", (event, ctx) => {
    ensureContext(ctx);
    // Observe source/text at OUR position in the input chain, not raw keystrokes. Earlier
    // hooks may already have transformed it; later hooks/preflight/queue removal may change
    // or drop delivery. This receipt proves none of those outcomes and never implies approval.
    const pendingIds = [...records.values()].filter(record => record.status === "pending").map(record => record.id);
    if ((event.source === "interactive" || event.source === "rpc") && pendingIds.length && event.text.trim()) {
      pi.appendEntry(QUESTION_INPUT_ENTRY_TYPE, { version: 1, source: event.source, text: event.text, pendingIds } satisfies QuestionInputReceipt);
    }
    // Never infer approval from unlabelled prose, images, generated extension input, or mixed
    // instructions. Do not consume/transform user input: the complete message still reaches Pi.
    if (event.source === "extension" || event.images?.length || active) return;
    const parsed = parseAnswerLabels(event.text);
    if (!parsed) return;
    for (const { id, text } of parsed) {
      reserve(id); // An explicit answered label must never later be allocated to another question.
      const record = records.get(id);
      if (record?.status !== "pending") continue;
      persist({ ...record, status: "answered", answer: { text }, delivery: "user", delivered: false, continuation: event.text });
    }
    refresh();
  });
  pi.on("agent_settled", (_event, ctx) => {
    ensureContext(ctx);
    rejectedReuse = false;
    // Settlement is notification-only: messages are already durable, so reconciliation need not
    // append more snapshots. Restoration performs the same reconciliation from those messages.
    for (const entry of ctx.sessionManager.getBranch()) if (entry.type === "message") confirmMessage(entry.message);
    // Missing queue entries do not prove failure (preflight is asynchronous). Every saved answer
    // requires durable confirmation or explicit /q Qn retry; never replay here.
    refresh();
  });
  pi.on("before_agent_start", (_event, ctx) => {
    ensureContext(ctx);
    const pending = attention().filter(record => record.status === "pending");
    const dismissed = [...records.values()].filter(record => record.status === "dismissed");
    if (!pending.length && !dismissed.length) return;
    return { message: {
      customType: "compact-tools:question-reminder", display: false,
      content: [
        ...(pending.length ? [`Unanswered user questions (not approvals):\n${pending.map(record => `Q${record.id}: ${record.question}`).join("\n")}`] : []),
        ...(dismissed.length ? [`Dismissed, still unanswered (NOT answers or approvals):\n${dismissed.map(record => `Q${record.id}: ${record.question} — ${record.resolution ? `agent dismissal: ${record.resolution.reason}` : "dismissed by the user"}`).join("\n")}\nDo not re-ask or reuse dismissed IDs. Dismissal authorizes no action.`] : []),
        "Reconcile these questions with the latest user reply: when it clearly answers a pending question, call resolve_question with the full observed reply, even without a Q-number or when mixed with other requests. Dismiss questions made obsolete by changed scope, with a reason. Leave ambiguous questions pending; do not re-ask answered questions.",
        "Do not infer answers from silence or unrelated input. Reuse an ID only for its unchanged pending question.",
      ].join("\n\n"),
    } };
  });

  pi.registerTool({
    name: QUESTION_TOOL_NAME,
    label: "Ask user",
    exposure: "model-only",
    renderShell: "self",
    executionMode: "sequential",
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    promptSnippet: "Ask the user one clarification, approval, or decision question with a persistent sequential ID.",
    promptGuidelines: [
      "Use ask_user only for questions you would otherwise ask; do not ask extra questions. Ask one per call. For yes/no questions, supply selectable Yes and No options; offer concrete choices for other decisions. Omit options only for genuinely open-ended questions. Custom text is always available; recommendations never select an answer.",
      "Questions supplement your response; they never replace it. Ask as soon as a question arises, including in the middle of work. Asking doesn't end your turn: continue work and explanations that don't depend on the answer, then give your normal response with the context needed to decide. Don't start actions that require the answer until the user submits it.",
      "Call ask_user ALONE in its assistant turn, never alongside other tool calls; explanatory text in the same message is expected. Sequential execution is NOT an authorization gate for siblings. Do not execute actions dependent on an answer until a later turn after an explicit user answer.",
      "For a new ask_user question, omit question_id or set it to null. Only the extension allocates Q-number IDs; never put a Qn label in the question text. Supply a number only for a known, unchanged pending question. After an ID error, follow the recovery instructions once; do not guess another ID.",
      "Never invent user answers, treat an unsubmitted selection or recommendation as approval, or treat dismissal/defer/unavailable/abort as an answer.",
      "Background workers must report their questions to the lead agent for interactive routing; headless calls remain unanswered. If ask_user is unavailable, ask labeled Qn prose; /q can capture it.",
    ],
    description: "Save ONE question for the user without opening an answer dialog. Asking doesn't end the turn: continue independent work and your response, but no action that requires the answer. Call ALONE, not with sibling tools: this is not a mechanical authorization fence. For a new question, omit question_id or set it to null; the tool assigns the ID. The user opens Questions or /q and explicitly submits an answer later; submission steers the next safe model turn without aborting tools. Supply Yes and No options for yes/no questions; omit options only for genuinely open-ended questions. Recommendations are not approval. Workers report questions to their lead.",
    parameters,
    async execute(toolCallId, params, signal, _onUpdate, ctx) {
      ensureContext(ctx);
      const question = withoutQuestionLabels(safe(params.question));
      const options = (params.options ?? []).map(option => ({ label: safe(option.label).trim(), ...(option.description ? { description: safe(option.description) } : {}) }));
      const recommended = params.recommended_option === undefined ? undefined : params.recommended_option - 1;
      if (!question || options.some(option => !option.label) || (recommended !== undefined && (recommended < 0 || recommended >= options.length)) || (params.rationale && recommended === undefined)) {
        return resultFor(undefined, "error", "Provide a nonempty question/options and a valid 1-based recommended_option; rationale requires a recommendation. No answer or approval was given.");
      }
      const requestedId = params.question_id ?? undefined;
      const previous = requestedId === undefined ? undefined : records.get(requestedId);
      if (requestedId !== undefined && (!previous || previous.status !== "pending" || previous.question !== question
        || ((previous.source !== "prose" || previous.options.length > 0) && optionsKey(previous.options) !== optionsKey(options)))) {
        const problem = !previous ? `Q${requestedId} is not on this branch.`
          : previous.status !== "pending" ? `Q${requestedId} is already ${previous.status}; do not re-ask it.`
            : `Q${requestedId} is pending with different wording or choices. Leave it pending; do not replace or duplicate it.`;
        const outcome = "No question was saved or changed, and no answer or approval was given.";
        // Allow one correction, but don't send a standalone call back to the model to guess again.
        if (rejectedReuse) {
          return resultFor(undefined, "error", `${problem} ${outcome} Stopped after a second rejected question ID. For a genuinely new question, omit question_id or set it to null.`, true);
        }
        rejectedReuse = true;
        return resultFor(undefined, "error", `${problem} ${outcome} If this is a genuinely new question, retry once with question_id omitted or null so ask_user can assign it. Do not try a different number.`);
      }
      rejectedReuse = false;
      if (previous && active?.id === previous.id) {
        // Preserve the object/scope the open dialog owns; replacing even an unchanged record
        // would invalidate its Submit/Dismiss identity guard and silently lose the user action.
        return resultFor(previous, "unavailable", `Q${previous.id} is already open. Its pending dialog was preserved; no answer or approval was given.`);
      }
      if (!idIsValid(nextId)) return resultFor(undefined, "error", "Question ID range exhausted. No answer or approval was given.");
      const record: QuestionRecord = { version: 1, id: previous?.id ?? nextId++, source: "tool", status: "pending", question, options, toolCallId,
        ...(recommended !== undefined ? { recommended } : {}), ...(params.rationale ? { rationale: safe(params.rationale) } : {}) };
      persist(record);
      listOffset = 0;
      refresh();
      const lastAssistant = [...ctx.sessionManager.getBranch()].reverse().find(entry => entry.type === "message" && entry.message.role === "assistant");
      const calls = lastAssistant?.type === "message" && lastAssistant.message.role === "assistant" ? lastAssistant.message.content.filter(block => block.type === "toolCall") : [];
      const mixed = calls.some(call => call.id === toolCallId) && calls.length > 1;
      if (ctx.mode !== "tui" || !ctx.hasUI || signal?.aborted || active || mixed) {
        return resultFor(record, "unavailable", mixed
          ? "Question deferred: ask_user must be called ALONE. It does not block sibling tools. No answer or approval was given; stop dependent actions and reopen /q."
          : "Interactive question UI unavailable or busy. This question remains pending; no answer or approval was given. The lead/user can reopen /q in TUI or send an explicit Qn: answer.");
      }
      // Never open UI from a tool call, even for an unchanged re-ask. The tool cannot hold
      // ordinary input hostage, nor turn an unknown/mixed batch into an authorization gate.
      return resultFor(record, "pending");
    },
    renderCall(_args, theme, context) {
      const record = toolRecords.get(context.toolCallId);
      const renderedSession = sessionId;
      return new QuestionTranscript(() => ({ text: questionStyle(theme, "Ask user", "questionText", "question") }),
        line => questionPaint(theme, line, "question"), theme, () => record, "top", () => openCard(record, renderedSession));
    },
    renderResult(result, _options, theme, context) {
      const details = result.details as QuestionDetails | undefined;
      const snapshot = readRecord(details?.question);
      const associated = snapshot?.toolCallId !== undefined && snapshot.toolCallId === context?.toolCallId;
      const renderedSession = sessionId;
      if (context?.invalidate) {
        transcriptInvalidators.set(context.toolCallId, context.invalidate);
        if (snapshot) {
          let calls = questionCalls.get(snapshot.id);
          if (!calls) { calls = new Set(); questionCalls.set(snapshot.id, calls); }
          calls.add(context.toolCallId);
        }
      }
      const current = () => liveQuestion(snapshot, renderedSession) ?? snapshot;
      const labelFor = (record: QuestionRecord | undefined) => {
        const status = details?.status === "error" ? "error" : record?.status ?? details?.status;
        return { status, label: `${record ? `Q${record.id} · ` : ""}${status === "answered"
          ? `Answered${record?.resolution || record?.delivered ? "" : " · saved, delivery unconfirmed"}`
          : status === "dismissed" ? record?.resolution ? "Dismissed by agent" : "Dismissed"
          : status === "error" ? "Not answered (error)" : "Pending"}` };
      };
      return new QuestionTranscript(() => {
        const record = current();
        const { status, label } = labelFor(record);
        const heading = status === "pending" ? [] : [questionStyle(theme, label,
          status === "answered" ? "success" : status === "error" ? "warning" : "muted", "question"), ...(record ? [""] : [])];
        const body = record ? questionLines(record) : [];
        const afterBody = body.at(-1) === "" ? [] : [""];
        return {
          // The actual question and all choices appear once, independently of the popup.
          text: [
            ...heading, ...body,
            ...(record?.answer ? [...afterBody, `Answer: ${safe(record.answer.text)}`] : []),
            ...(status === "dismissed" && record?.resolution ? [...afterBody, `Reason: ${safe(record.resolution.reason)}`] : []),
            ...(details?.reason && status === "error" ? [safe(details.reason)] : []),
          ].join("\n"),
          bufferAfterText: record ? [...heading, body[0]].join("\n") : undefined,
        };
      }, (line, separator) => questionPaint(theme, line, separator ? "questionSeparator" : "question"), theme, current, "both",
      () => associated && details?.status !== "error" && openCard(snapshot, renderedSession), width => {
        const live = associated ? liveQuestion(snapshot, renderedSession) : undefined;
        if (details?.status === "error" || live?.status !== "pending" || width <= 0) return;
        const offset = 1; // Pending results begin with only the filled top buffer.
        const rows: number[] = [];
        // The ID, status, choices and filled outer buffers are not question text.
        let prefix = `Q${live.id}:`;
        for (const [index, line] of wrapTextWithAnsi(`Q${live.id}: ${safe(live.question)}`, width).entries()) {
          let text = stripTerminalSequences(truncateToWidth(line, width, "", true)).trim();
          while (prefix && text.startsWith(prefix[0])) { prefix = prefix.slice(1); text = text.slice(1).trimStart(); }
          if (!prefix && text.trim()) rows.push(offset + index);
        }
        return { identity: live, rows };
      });
    },
  });

  pi.registerTool({
    name: QUESTION_RESOLUTION_TOOL_NAME,
    label: "Resolve question",
    exposure: "model-only",
    executionMode: "sequential",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    promptSnippet: "Mark an existing question answered from chat, or dismiss it as obsolete.",
    promptGuidelines: [
      "Resolve only still-pending questions; submitted UI choices and labeled answers may already be recorded, so do not resolve those again. When the user clearly answers a pending question in normal conversation, call resolve_question promptly, even without a Q-number or when the reply includes other requests. Do not ask them to repeat the answer. Dismiss a question with a reason when changed scope makes it obsolete; leave ambiguous questions pending.",
      "Resolve existing questions only; do not ask extra questions or reuse resolved IDs. Quote the full relevant user reply and consider later cancellations/revocations; never invent answers or infer them from silence/unrelated input.",
      "Validation checks recorded text, not intent or authorization. Resolution never resends input or grants permission; dismissal is not an answer or approval. Existing authorization requirements still apply.",
      "If resolution fails, retry at most once and only if you can correct the reported problem. Otherwise report that the question was not resolved and continue with the rest of the request.",
    ],
    description: "Resolve one pending question. answered requires the exact full user reply, backed by observed input and matching chat on this branch. dismissed requires a reason the question is obsolete and ignores user_message. No dialog, resend, or new authorization; identical retries change nothing.",
    parameters: resolutionParameters,
    async execute(toolCallId, params, signal, _onUpdate, ctx) {
      ensureContext(ctx);
      const record = records.get(params.question_id);
      const reply = (error: boolean, text: string, question = record) => ({
        content: [{ type: "text" as const, text }],
        details: { status: error ? "error" : question?.status, question_id: question?.id },
        ...(error ? { isError: true } : {}),
      });
      const reason = safe(params.reason).trim();
      if (signal?.aborted) return reply(true, "Resolution cancelled; nothing changed.");
      if (!idIsValid(params.question_id) || !record) return reply(true, `Q${params.question_id}: no question on this branch; nothing changed.`);
      if (!reason || !["answered", "dismissed"].includes(params.resolution)) {
        return reply(true, "Provide a nonempty reason and set resolution to answered or dismissed. Nothing changed.");
      }
      if (params.resolution === "answered" && (typeof params.user_message !== "string" || !params.user_message.trim())) {
        return reply(true, "Marking a question answered requires the exact full observed user_message. Nothing changed.");
      }
      if (record.status !== "pending") {
        if (record.status === params.resolution && record.resolution?.reason === reason
          && (params.resolution === "dismissed" || record.resolution.evidence?.text === params.user_message)) {
          return reply(false, `Q${record.id}: already ${record.status}; nothing changed.`);
        }
        return reply(true, `Q${record.id}: already resolved; history cannot be changed.`);
      }
      const evidence = params.resolution === "answered" ? evidenceFor(ctx, record.id, params.user_message!) : undefined;
      if (params.resolution === "answered" && !evidence) {
        return reply(true, `Q${record.id}: no matching observed user reply and chat entry. Leave pending; do not invent an answer.`);
      }
      const resolution: QuestionResolution = { actor: "agent", reason, toolCallId, ...(evidence ? { evidence } : {}) };
      // delivered=true is existing handled/no-resend bookkeeping, NOT causal input-delivery
      // confirmation. Evidence stays in the saved record, not the chat display.
      const resolved: QuestionRecord = evidence
        ? { ...record, status: "answered", answer: { text: evidence.text }, delivery: "user", delivered: true, resolution }
        : { ...record, status: "dismissed", resolution };
      // Append before invalidating UI; a failed write leaves the original pending dialog/state.
      persist(resolved);
      if (active?.id === record.id) active.close({ kind: "defer" });
      refresh();
      return reply(false, evidence
        ? `Q${record.id}: marked answered.`
        : `Q${record.id}: dismissed as obsolete.`, resolved);
    },
  });

  const answerQuestion = async (args: string, ctx: ExtensionContext) => {
    ensureContext(ctx);
    if (ctx.mode !== "tui" || !ctx.hasUI) {
      ctx.ui.notify("Questions require TUI. Nothing was answered; resume in interactive mode or send an explicit Qn: answer.", "warning");
      return;
    }
    if (active) { ctx.ui.notify(`Q${active.id} is already open. Escape defers it.`, "info"); return; }
    if (retryConfirmation) { ctx.ui.notify(`Q${retryConfirmation.id}: retry confirmation is already open. Nothing was resent.`, "info"); return; }
    const match = /^(?:Q)?([1-9]\d*)(?:\s+(retry))?$/i.exec(args.trim());
    if (args.trim() && !match) { ctx.ui.notify("Use /q, /q Q<number>, or /q Q<number> retry to explicitly resend a saved answer.", "warning"); return; }
    // The void sendUserMessage API can fail asynchronously before message_end/agent_settled.
    // Recheck durable history here; never silently assume an issued answer was delivered or failed.
    for (const entry of ctx.sessionManager.getBranch()) if (entry.type === "message") confirmMessage(entry.message);
    const pending = attention();
    const record = match ? records.get(Number(match[1])) : pending.find(record => record.status === "pending") ?? pending[0];
    const retry = Boolean(match?.[2]);
    if (!record || record.status === "dismissed" || (record.status === "answered" && record.delivered)) { refresh(); ctx.ui.notify("No pending question with that ID.", "info"); return; }
    if (retry && record.status !== "answered") { ctx.ui.notify(`Q${record.id} has no saved answer to resend. Use /q Q${record.id} to answer it.`, "warning"); return; }
    if (retry && (!ctx.isIdle() || ctx.hasPendingMessages())) { ctx.ui.notify(`Q${record.id}: cannot retry while Pi is busy or has queued messages. No duplicate answer was sent.`, "warning"); return; }
    if (record.status === "answered" && !retry) {
      refresh();
      if (!ctx.isIdle() || ctx.hasPendingMessages()) {
        ctx.ui.notify(`Q${record.id}: answer submitted; waiting for delivery. Nothing was resent.`, "info");
        return;
      }
      ctx.ui.notify(`Q${record.id}: answer saved, but delivery is unconfirmed. After fixing any failure, /q Q${record.id} retry explicitly resends the saved answer. An unconfirmed send may still arrive; retry can duplicate it.`, "warning");
      return;
    }
    const stamp = generation;
    if (retry) {
      const confirmation = { id: record.id };
      retryConfirmation = confirmation;
      let accepted = false;
      try {
        accepted = await ctx.ui.confirm(`Resend saved answer to Q${record.id}?`,
          "Delivery is unconfirmed. The earlier asynchronous send may still arrive even while Pi appears idle. Resending can duplicate the answer and start another model run. Resend this saved answer anyway?");
      } catch {
        // A closing/unavailable UI never authorizes a resend.
      } finally {
        if (retryConfirmation === confirmation) retryConfirmation = undefined;
      }
      if (!accepted || !sameGeneration(stamp) || ctx.signal?.aborted || ctx.sessionManager.getSessionId() !== sessionId) return;
      // Delivery/session/queue state may change while confirmation owns the screen.
      for (const entry of ctx.sessionManager.getBranch()) if (entry.type === "message") confirmMessage(entry.message);
      if (records.get(record.id) !== record || record.delivered) { refresh(); return; }
      if (!ctx.isIdle() || ctx.hasPendingMessages()) {
        refresh();
        ctx.ui.notify(`Q${record.id}: Pi became busy or has queued messages. Nothing was resent.`, "info");
        return;
      }
    }
    let answered = record;
    if (record.status === "pending") {
      const outcome = await show(record, ctx, ctx.signal);
      if (!sameGeneration(stamp) || ctx.signal?.aborted || records.get(record.id) !== record) return;
      if (outcome.kind === "dismiss") {
        // Explicit removal only: no answer, delivery, continuation, or automatic model turn.
        persist({ ...record, status: "dismissed" });
        refresh();
        return;
      }
      if (outcome.kind !== "answer") return;
      if (!outcome.answer.text.trim() || (outcome.answer.optionIndex !== undefined
        && (!Number.isInteger(outcome.answer.optionIndex) || !record.options[outcome.answer.optionIndex]))) return;
      // Another explicit user answer may have arrived while this dialog was open.
      if (records.get(record.id) !== record) return;
      answered = { ...record, status: "answered", answer: structuredClone(outcome.answer), delivery: "user", delivered: false };
    }
    // An undelivered tool answer is recovered only by this explicit user command, not replayed
    // on startup. Pi's public void sendUserMessage cannot atomically commit with session state.
    answered = { ...answered, delivery: "user", continuation: answerMessage(answered), delivered: false };
    persist(answered);
    refresh();
    try {
      // Steering reaches the next safe model boundary; it does not abort active tools.
      pi.sendUserMessage(answered.continuation!, { deliverAs: "steer", expandPromptTemplates: false });
      refresh(); // A synchronous queue transition is visible without duplicating Pi's indicator.
    } catch (error) {
      ctx.ui.notify(`Q${answered.id}: answer saved, but delivery failed. Use /q Q${answered.id} retry to resend. ${safe(String(error))}`, "error");
    }
  };
  pi.registerCommand("q", {
    description: "Open pending questions: /q [Qn]. /q Qn retry requires duplicate-risk confirmation before resending an unconfirmed saved answer.",
    handler: answerQuestion,
  });
  pi.registerCommand("questions", {
    description: "Compatibility alias for /q [Qn] or /q Qn retry.",
    handler: answerQuestion,
  });
}
