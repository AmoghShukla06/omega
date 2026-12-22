/**
 * The Ink chat app's state + reducer. Pure and testable (no Ink, no React) — the React app holds this
 * via useReducer and feeds it the controller's events through `applyTuiEvent`. Keeping the reducer pure
 * means the whole app's data behavior is verifiable without rendering.
 */
import type {
  TuiApprovalRequest,
  TuiMessage,
  TuiModelOption,
  TuiStatus,
  TuiThinking,
  TuiTool,
  TuiToolCard
} from "./types.js";
import { looksLikeDiff, summarizeDiff } from "./markdown-format.js";
import type { SocietyTree } from "../../society/contract.js";
import { deriveTuiToolState } from "./tool-result-status.js";
import { classifyToolProgressCategory, coalesceProgressSegments } from "./tool-progress.js";

export interface TuiAppState {
  readonly messages: readonly TuiMessage[];
  /** Live assistant text streaming for the current turn (empty when not streaming). */
  readonly streaming: string;
  readonly thinking?: TuiThinking | undefined;
  readonly tools: readonly TuiTool[];
  /** Settled tools waiting for a text/turn boundary, where read-only bursts can be coalesced. */
  readonly toolRun: readonly TuiToolCard[];
  readonly status: TuiStatus;
  /** Pending approvals in arrival order; resolution is always correlated by id. */
  readonly approvals: readonly TuiApprovalRequest[];
  readonly modelOptions: readonly TuiModelOption[];
  readonly showModelPicker: boolean;
  readonly showCommandPalette: boolean;
  readonly onboarding: boolean;
  /** Live society org tree for the in-flight society turn (undefined when no society turn is running). */
  readonly societyTree?: SocietyTree | undefined;
  /**
   * Count of GENUINE turn/command completions (status frames carrying `settledTurn: true`), plus the
   * one startup-ready frame (`sessionReady: true`) that ends the "starting" busy period. The App's
   * queue drain keys on this — never on a bare busy edge, which also fires on interrupt (Esc and
   * Ctrl-C hold the queue) and on a slash command finishing while a model turn is still streaming.
   */
  readonly turnsSettled: number;
  /** Count of rows whose text was replaced in place; scrollback output has to be redrawn to show it. */
  readonly rowRewrites: number;
  readonly exited: boolean;
}

export function initialTuiState(status: TuiStatus, onboarding = false): TuiAppState {
  return {
    messages: [],
    streaming: "",
    tools: [],
    toolRun: [],
    status,
    approvals: [],
    modelOptions: [],
    showModelPicker: false,
    showCommandPalette: false,
    onboarding,
    turnsSettled: 0,
    rowRewrites: 0,
    exited: false
  };
}

export type TuiEvent =
  | { readonly type: "message"; readonly message: TuiMessage }
  | { readonly type: "loadTranscript"; readonly messages: readonly TuiMessage[] }
  | { readonly type: "streamDelta"; readonly text: string }
  | { readonly type: "streamEnd" }
  | { readonly type: "tool"; readonly tool: TuiTool }
  | { readonly type: "thinking"; readonly thinking: TuiThinking }
  | { readonly type: "status"; readonly status: Partial<TuiStatus> }
  | { readonly type: "approval"; readonly request: TuiApprovalRequest }
  | { readonly type: "approvalResolved"; readonly id: string }
  | { readonly type: "modelOptions"; readonly options: readonly TuiModelOption[] }
  | { readonly type: "societyTree"; readonly tree: SocietyTree | undefined }
  | { readonly type: "showModelPicker"; readonly show: boolean }
  | { readonly type: "showCommandPalette"; readonly show: boolean }
  | { readonly type: "onboarding"; readonly show: boolean }
  | { readonly type: "localEcho"; readonly text: string }
  | { readonly type: "system"; readonly text: string }
  | { readonly type: "clear" }
  | { readonly type: "exit" };

let messageSeq = 0;
function nextId(prefix: string): string {
  messageSeq += 1;
  return `${prefix}-${messageSeq}`;
}

/**
 * Hard character cap on `output` and `raw` retained on settled tool cards inside `TuiAppState.messages`.
 * Compact card rendering truncates at 4,000 chars and verbose mode renders a bounded window; capping
 * settled payloads prevents 200+ turn TUI sessions from retaining megabytes of raw tool dumps.
 */
export const MAX_SETTLED_TOOL_CARD_CHARS = 16_384;
const SETTLED_TOOL_CARD_HEAD_CHARS = 4_096;

function capSettledToolText(text: string): string {
  if (text.length <= MAX_SETTLED_TOOL_CARD_CHARS) return text;
  const tailChars = MAX_SETTLED_TOOL_CARD_CHARS - SETTLED_TOOL_CARD_HEAD_CHARS;
  const hiddenChars = text.length - MAX_SETTLED_TOOL_CARD_CHARS;
  return `${text.slice(0, SETTLED_TOOL_CARD_HEAD_CHARS)}\n…(${hiddenChars} chars truncated)\n${text.slice(-tailChars)}`;
}

function toolCardFromEvent(tool: TuiTool): TuiToolCard {
  const fullDiffSource =
    tool.raw !== undefined && looksLikeDiff(tool.raw) && tool.raw.length > (tool.output?.length ?? 0)
      ? tool.raw
      : tool.output !== undefined && looksLikeDiff(tool.output)
        ? tool.output
        : undefined;
  const diffTruncated = fullDiffSource !== undefined && fullDiffSource.length > MAX_SETTLED_TOOL_CARD_CHARS;
  const diffSummary = diffTruncated ? summarizeDiff(fullDiffSource) : undefined;
  const diffTotalLines = diffTruncated ? fullDiffSource.split("\n").length : undefined;
  return {
    name: tool.name,
    state: tool.state,
    ...(tool.detail !== undefined ? { detail: tool.detail } : {}),
    ...(tool.output !== undefined ? { output: capSettledToolText(tool.output) } : {}),
    ...(tool.outputPath !== undefined ? { outputPath: tool.outputPath } : {}),
    ...(tool.raw !== undefined ? { raw: capSettledToolText(tool.raw) } : {}),
    ...(tool.summary !== undefined ? { summary: tool.summary } : {}),
    ...(tool.elapsedMs !== undefined ? { elapsedMs: tool.elapsedMs } : {}),
    ...(tool.executionTarget !== undefined ? { executionTarget: tool.executionTarget } : {}),
    ...(diffSummary !== undefined ? { diffSummary } : {}),
    ...(diffTruncated ? { diffTruncated: true } : {}),
    ...(diffTotalLines !== undefined ? { diffTotalLines } : {})
  };
}

const TOOL_RUN_COALESCE_MIN = 2;

function flushToolRun(state: TuiAppState): Pick<TuiAppState, "messages" | "toolRun"> {
  if (state.toolRun.length === 0) return { messages: state.messages, toolRun: [] };

  const messages = [...state.messages];
  for (const segment of coalesceProgressSegments(state.toolRun, TOOL_RUN_COALESCE_MIN)) {
    if (segment.kind === "group") {
      messages.push({ id: nextId("toolgroup"), role: "tool", text: "", toolGroup: segment.tools });
    } else {
      messages.push({ id: nextId("tool"), role: "tool", text: segment.tool.detail ?? "", tool: segment.tool });
    }
  }
  return { messages, toolRun: [] };
}

/** Add a new row. Row ids are render keys, so a row whose id is taken is shown under a free one. */
function appendTuiMessage(messages: readonly TuiMessage[], message: TuiMessage): readonly TuiMessage[] {
  const taken = (id: string): boolean => messages.some((row) => row.id === id);
  if (!taken(message.id)) return [...messages, message];
  let suffix = messages.length;
  while (taken(`${message.id}:${suffix}`)) suffix += 1;
  return [...messages, { ...message, id: `${message.id}:${suffix}` }];
}

/** Put a message in the transcript: a marked update replaces its row, everything else is a new row. */
function placeTuiMessage(
  state: TuiAppState,
  messages: readonly TuiMessage[],
  message: TuiMessage
): Pick<TuiAppState, "messages" | "rowRewrites"> {
  const index = message.updatesRow === true ? messages.findIndex((row) => row.id === message.id) : -1;
  if (index < 0) return { messages: appendTuiMessage(messages, message), rowRewrites: state.rowRewrites };
  return {
    messages: messages.map((row, rowIndex) => (rowIndex === index ? message : row)),
    rowRewrites: state.rowRewrites + (messages[index]?.text === message.text ? 0 : 1)
  };
}

/** Replayed or restored records may contain the same id more than once; keep the latest payload once. */
function dedupeTuiMessages(messages: readonly TuiMessage[]): readonly TuiMessage[] {
  const deduped: TuiMessage[] = [];
  const positions = new Map<string, number>();
  for (const message of messages) {
    const index = positions.get(message.id);
    if (index === undefined) {
      positions.set(message.id, deduped.length);
      deduped.push(message);
    } else {
      deduped[index] = message;
    }
  }
  return deduped;
}

export function applyTuiEvent(state: TuiAppState, event: TuiEvent): TuiAppState {
  switch (event.type) {
    case "message": {
      const flushed = flushToolRun(state);
      // A notice must never erase the answer the operator is reading: only an assistant message (the
      // text that replaces the stream) or an explicit `discard` clears the live buffer.
      const disposition = event.message.liveStream ?? (event.message.role === "assistant" ? "discard" : "keep");
      if (disposition === "keep") {
        return { ...state, ...placeTuiMessage(state, flushed.messages, event.message), toolRun: [] };
      }
      const folded: readonly TuiMessage[] = disposition === "fold" && state.streaming.trim().length > 0
        ? [{ id: nextId("a"), role: "assistant", text: state.streaming }]
        : [];
      return { ...state, ...placeTuiMessage(state, [...flushed.messages, ...folded], event.message), toolRun: [], streaming: "", thinking: undefined };
    }
    case "loadTranscript":
      // Replace the transcript wholesale (resume reload, SE1b). Caller bumps the Static reset key.
      return { ...state, messages: dedupeTuiMessages(event.messages), toolRun: [], streaming: "", tools: [], thinking: undefined, societyTree: undefined };
    case "streamDelta":
      return { ...state, streaming: state.streaming + event.text };
    case "streamEnd": {
      // The society tree is turn-scoped progress (like tools) — clear it when the turn settles; the final
      // answer has already folded into the assistant message.
      const flushed = flushToolRun(state);
      if (state.streaming.length === 0) {
        return { ...state, messages: flushed.messages, toolRun: [], tools: [], societyTree: undefined, ...(state.thinking !== undefined ? { thinking: undefined } : {}) };
      }
      const finalized: TuiMessage = { id: nextId("a"), role: "assistant", text: state.streaming };
      return {
        ...state,
        messages: [...flushed.messages, finalized],
        toolRun: [],
        streaming: "",
        tools: [],
        thinking: undefined,
        societyTree: undefined
      };
    }
    case "tool": {
      const effectiveState = deriveTuiToolState(event.tool);
      const eventTool = effectiveState === event.tool.state ? event.tool : { ...event.tool, state: effectiveState };
      const idx = state.tools.findIndex((t) => t.id === eventTool.id);
      const tools = idx >= 0
        ? state.tools.map((t) => (t.id === eventTool.id ? eventTool : t))
        : [...state.tools, eventTool];
      if (eventTool.state === "ok" || eventTool.state === "failed") {
        const remaining = tools.filter((t) => t.id !== eventTool.id);
        const card = toolCardFromEvent(eventTool);
        if (eventTool.state === "ok" && classifyToolProgressCategory(card) !== "other") {
          return { ...state, tools: remaining, toolRun: [...state.toolRun, card] };
        }
        const flushed = flushToolRun(state);
        const standalone: TuiMessage = { id: `tool-${eventTool.id}-${eventTool.state}`, role: "tool", text: eventTool.detail ?? "", tool: card };
        return { ...state, tools: remaining, toolRun: [], messages: appendTuiMessage(flushed.messages, standalone) };
      }
      return { ...state, tools };
    }
    case "thinking":
      return { ...state, thinking: event.thinking };
    case "status": {
      // A settle frame BUMPS the completion counter (the drain trigger) instead of parking a sticky
      // flag in `status` — later partial frames must not read as fresh completions.
      const { settledTurn, sessionReady, ...statusPatch } = event.status;
      return {
        ...state,
        status: { ...state.status, ...statusPatch },
        ...(settledTurn === true || sessionReady === true ? { turnsSettled: state.turnsSettled + 1 } : {})
      };
    }
    case "approval": {
      const index = state.approvals.findIndex((request) => request.id === event.request.id);
      const approvals = index < 0
        ? [...state.approvals, event.request]
        : state.approvals.map((request, requestIndex) => requestIndex === index ? event.request : request);
      return { ...state, approvals };
    }
    case "approvalResolved": {
      const index = state.approvals.findIndex((request) => request.id === event.id);
      if (index < 0) return state;
      return { ...state, approvals: state.approvals.filter((request) => request.id !== event.id) };
    }
    case "modelOptions":
      return { ...state, modelOptions: event.options };
    case "societyTree":
      return { ...state, societyTree: event.tree };
    case "showModelPicker":
      return { ...state, showModelPicker: event.show };
    case "showCommandPalette":
      return { ...state, showCommandPalette: event.show };
    case "onboarding":
      return { ...state, onboarding: event.show };
    case "localEcho": {
      const flushed = flushToolRun(state);
      return { ...state, toolRun: [], messages: [...flushed.messages, { id: nextId("u"), role: "user", text: event.text }] };
    }
    case "system": {
      const flushed = flushToolRun(state);
      return { ...state, toolRun: [], messages: [...flushed.messages, { id: nextId("s"), role: "system", text: event.text }] };
    }
    case "clear":
      return { ...state, messages: [], toolRun: [], streaming: "", tools: [], thinking: undefined, societyTree: undefined };
    case "exit":
      return { ...state, exited: true };
    default:
      return state;
  }
}
