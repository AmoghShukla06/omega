import stringWidth from "string-width";
import { chatOutputColumns } from "./terminal-io.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";
import { BRAILLE_SPINNER_FRAMES, chatStyle, resolveChatColor } from "./theme.js";

// Premium braille spinner (modern CLI standard), replacing the old ASCII `- \ | /`.
const ACTIVITY_FRAMES = BRAILLE_SPINNER_FRAMES;
const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const DEFAULT_INTERRUPT_HINT = "Ctrl-C, /stop, or /cancel to interrupt";
const ACTIVE_INPUT_HINT = "input: text queues next; command slash drains after turn";
const FIRST_RESPONSE_HINT = "first response can take a moment";
const PHASE_PROGRESS_HINTS: Record<ChatActivityPhase, string> = {
  waiting: "next=first model event",
  thinking: "next=first text or tool call",
  tool: "next=tool result",
  composing: "next=live answer text",
  retrying: "next=bounded retry attempt",
  blocked: "next=operator action"
};

export type ChatActivityState = "queued" | "running" | "streaming" | "retrying" | "blocked";

export interface ChatActivityIndicatorInput {
  readonly io: ChatCommandIo;
  readonly enabled: boolean;
  readonly label: string;
  readonly state?: ChatActivityState;
  readonly hint?: string;
  readonly intervalMs?: number;
  readonly maxWidth?: number;
  readonly now?: () => number;
}

export interface ChatActivityIndicator {
  setLabel(label: string, hint?: string, state?: ChatActivityState): void;
  start(): void;
  stop(): void;
}

export type ChatActivityPhase = "waiting" | "thinking" | "tool" | "composing" | "retrying" | "blocked";

export interface ChatActivityDescriptorInput {
  readonly phase: ChatActivityPhase;
  readonly turn: number;
  readonly model: string;
  readonly attempt?: number;
  readonly maxAttempts?: number;
  readonly toolName?: string;
  readonly toolIndex?: number;
  readonly toolCount?: number;
  readonly detail?: string;
  /** Tool phase only: a one-line progress chip (an orchestration run's) shown as the label after the turn. */
  readonly progress?: string;
  readonly interruptHint?: string;
  readonly queuedInputs?: number;
  readonly queuedCommands?: number;
  /** A one-shot launch (ChatCommandIo.oneShot): nothing can be typed while it runs, so no queue or input hints. */
  readonly oneShot?: boolean;
}

export interface ChatActivityDescriptor {
  readonly state: ChatActivityState;
  readonly label: string;
  readonly hint: string;
}

interface ChatActivityPaint {
  pauses: number;
  readonly clearFrames: Set<() => void>;
}

// Gate IO can be copied to add workspace scope. Paint ownership follows the output, not that wrapper.
const activityPaint = new WeakMap<object, ChatActivityPaint>();

function paintFor(io: ChatCommandIo): ChatActivityPaint {
  return paintForOutput(io.stdout ?? process.stdout);
}

function paintForOutput(output: object): ChatActivityPaint {
  let paint = activityPaint.get(output);
  if (paint === undefined) {
    paint = { pauses: 0, clearFrames: new Set() };
    activityPaint.set(output, paint);
  }
  return paint;
}

/**
 * Make `wrapper`, an output that writes through to `output`, one terminal with it for {@link pauseChatActivity}.
 * An approval prompts on the terminal itself while the turn's activity line may write through a filter.
 */
export function shareChatActivityPaint(wrapper: object, output: object): void {
  activityPaint.set(wrapper, paintForOutput(output));
}

/** Clear transient paint before a card takes input. The idempotent return value resumes painting.
 * Nested approvals share the pause; starts, label updates and stops cannot repaint their input row.
 */
export function pauseChatActivity(io: ChatCommandIo): () => void {
  const paint = paintFor(io);
  paint.pauses += 1;
  if (paint.pauses === 1) {
    for (const clear of paint.clearFrames) clear();
  }
  let resumed = false;
  return () => {
    if (resumed) return;
    resumed = true;
    paint.pauses -= 1;
  };
}

export function createChatActivityIndicator(input: ChatActivityIndicatorInput): ChatActivityIndicator {
  const paint = paintFor(input.io);
  let active = false;
  let rendered = false;
  let frameIndex = 0;
  let startedAt = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  const now = input.now ?? (() => Date.now());
  let label = input.label;
  let state = input.state;
  let hint = input.hint;

  const clearFrame = (): void => {
    if (!rendered) return;
    rendered = false;
    const indent = "  ".slice(0, Math.max(0, chatOutputColumns(input.io) ?? 2));
    writeOut(input.io, `\r${indent}\u001b[K`);
  };

  const render = (): void => {
    if (!active || !input.enabled || paint.pauses > 0) {
      return;
    }
    rendered = true;
    const columns = chatOutputColumns(input.io);
    const maxWidth = input.maxWidth === undefined || input.maxWidth <= 0 ? columns : Math.min(input.maxWidth, columns ?? input.maxWidth);
    writeOut(input.io, renderChatActivityFrame({
      frame: ACTIVITY_FRAMES[frameIndex % ACTIVITY_FRAMES.length]!,
      label,
      ...(state !== undefined ? { state } : {}),
      elapsedMs: Math.max(0, now() - startedAt),
      ...(hint !== undefined ? { hint } : {}),
      ...(maxWidth !== undefined ? { maxWidth } : {}),
      color: resolveChatColor(input.io)
    }));
    frameIndex += 1;
  };

  return {
    setLabel(nextLabel: string, nextHint?: string, nextState?: ChatActivityState): void {
      label = nextLabel;
      hint = nextHint;
      state = nextState;
      startedAt = now();
      render();
    },
    start(): void {
      if (!input.enabled || active) {
        return;
      }
      active = true;
      paint.clearFrames.add(clearFrame);
      startedAt = now();
      render();
      timer = setInterval(render, input.intervalMs ?? 120);
      timer.unref?.();
    },
    stop(): void {
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
      active = false;
      clearFrame();
      paint.clearFrames.delete(clearFrame);
    }
  };
}

export function renderChatActivityFrame(input: {
  readonly frame: string;
  readonly label: string;
  readonly state?: ChatActivityState;
  readonly elapsedMs?: number;
  readonly hint?: string;
  readonly maxWidth?: number;
  readonly color?: boolean;
}): string {
  const elapsed = input.elapsedMs === undefined ? "" : ` ${formatElapsed(input.elapsedMs)}`;
  const label = compactActivityText(input.label, 96) ?? "working";
  const hintText = input.hint === undefined ? undefined : compactActivityFrameText(input.hint, 140);
  const hint = hintText === undefined ? "" : ` | ${hintText}`;
  const state = input.state === undefined ? "" : ` ${formatActivityState(input.state)}`;
  const line = `  ${input.frame}${state} ${label}${elapsed}${hint}`;
  // Truncate the PLAIN line (correct visible width), then accent the spinner glyph (ANSI added
  // after truncation keeps the width math right).
  const truncated = truncateActivityLine(line, input.maxWidth);
  const styled = input.color === true ? truncated.replace(input.frame, chatStyle(true).accent(input.frame)) : truncated;
  return `\r${styled}\u001b[K`;
}

export function describeChatActivity(input: ChatActivityDescriptorInput): ChatActivityDescriptor {
  const interrupt = input.interruptHint ?? DEFAULT_INTERRUPT_HINT;
  // Existing trace boundaries provide model progress, not an exact verifier-start signal. Keep
  // these additive labels compact so phase, elapsed time and the interrupt action fit at 80 columns.
  if (input.phase === "thinking" && (input.detail === "generating" || input.detail === "working")) {
    return {
      state: "running",
      label: `turn ${input.turn} ${input.detail}`,
      hint: joinActivityHints([
        interrupt,
        input.oneShot === true ? undefined : activityQueueHint(input),
        `model=${input.model}`,
      ]),
    };
  }
  if (input.phase === "waiting") {
    return {
      state: "queued",
      label: `turn ${input.turn} queued: waiting for model`,
      hint: joinActivityHints([
        activityStatuslineHint(input.phase),
        activityQueueChipHint(input),
        `model=${input.model}`,
        activityAttemptHint(input),
        PHASE_PROGRESS_HINTS.waiting,
        activityQueueHint(input),
        input.turn === 1 ? FIRST_RESPONSE_HINT : undefined,
        activeInputHint(input),
        interrupt
      ])
    };
  }
  if (input.phase === "tool") {
    const tool = compactActivityText(input.toolName ?? "tool", 40) ?? "tool";
    return {
      state: "running",
      label: input.progress !== undefined && input.progress.length > 0 ? `turn ${input.turn} ${input.progress}` : `turn ${input.turn} running tool: ${tool}`,
      hint: joinActivityHints([
        activityStatuslineHint(input.phase),
        activityQueueChipHint(input),
        activityToolHint(input),
        PHASE_PROGRESS_HINTS.tool,
        `model=${input.model}`,
        activityQueueHint(input),
        activeInputHint(input),
        interrupt
      ])
    };
  }
  if (input.phase === "composing") {
    return {
      state: "streaming",
      label: `turn ${input.turn} streaming answer`,
      hint: joinActivityHints([
        activityStatuslineHint(input.phase),
        activityQueueChipHint(input),
        `model=${input.model}`,
        PHASE_PROGRESS_HINTS.composing,
        input.toolCount !== undefined ? `tools=${input.toolCount}` : undefined,
        activityQueueHint(input),
        activeInputHint(input),
        interrupt
      ])
    };
  }
  if (input.phase === "retrying") {
    return {
      state: "retrying",
      label: `turn ${input.turn} retrying provider request`,
      hint: joinActivityHints([
        activityStatuslineHint(input.phase),
        activityQueueChipHint(input),
        activityAttemptHint(input),
        input.detail,
        PHASE_PROGRESS_HINTS.retrying,
        activityQueueHint(input),
        activeInputHint(input),
        interrupt
      ])
    };
  }
  if (input.phase === "blocked") {
    return {
      state: "blocked",
      label: `turn ${input.turn} needs action`,
      hint: joinActivityHints([
        activityStatuslineHint(input.phase),
        activityQueueChipHint(input),
        `model=${input.model}`,
        input.detail,
        PHASE_PROGRESS_HINTS.blocked,
        activityQueueHint(input),
        input.oneShot === true ? undefined : "inspect /activity --json or /status --json"
      ])
    };
  }
  return {
    state: "running",
    label: `turn ${input.turn} thinking`,
    hint: joinActivityHints([
      activityStatuslineHint(input.phase),
      activityQueueChipHint(input),
      `model=${input.model}`,
      activityAttemptHint(input),
      PHASE_PROGRESS_HINTS.thinking,
      activityQueueHint(input),
      activeInputHint(input),
      interrupt
    ])
  };
}

function formatActivityState(state: ChatActivityState): string {
  return `[${state}]`;
}

function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) {
    return `${seconds}s`;
  }
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return `${minutes}m${String(rest).padStart(2, "0")}s`;
}

function truncateActivityLine(line: string, maxWidth: number | undefined): string {
  if (maxWidth === undefined || stringWidth(line) <= maxWidth) return line;
  if (maxWidth <= 0) return "";
  const suffix = maxWidth <= 3 ? "" : "...";
  let left = maxWidth - suffix.length;
  let prefix = "";
  for (const { segment } of GRAPHEMES.segment(line)) {
    const width = stringWidth(segment);
    if (width > left) break;
    left -= width;
    prefix += segment;
  }
  return prefix + suffix;
}

function activityAttemptHint(input: Pick<ChatActivityDescriptorInput, "attempt" | "maxAttempts">): string | undefined {
  if (input.attempt === undefined) {
    return undefined;
  }
  if (input.maxAttempts !== undefined) {
    return `attempt=${input.attempt}/${input.maxAttempts}`;
  }
  return `attempt=${input.attempt}`;
}

function activityToolHint(input: Pick<ChatActivityDescriptorInput, "toolIndex" | "toolCount">): string | undefined {
  if (input.toolIndex === undefined) {
    return undefined;
  }
  if (input.toolCount !== undefined) {
    return `tool=${input.toolIndex}/${input.toolCount}`;
  }
  return `tool=${input.toolIndex}`;
}

function activeInputHint(input: Pick<ChatActivityDescriptorInput, "oneShot">): string | undefined {
  return input.oneShot === true ? undefined : ACTIVE_INPUT_HINT;
}

function activityQueueHint(input: Pick<ChatActivityDescriptorInput, "queuedInputs" | "queuedCommands">): string | undefined {
  const queuedInputs = normalizeQueueCount(input.queuedInputs);
  const queuedCommands = normalizeQueueCount(input.queuedCommands);
  if (queuedInputs === 0 && queuedCommands === 0) {
    return undefined;
  }
  return `queue=${queuedInputs + queuedCommands} local (${queuedInputs} next, ${queuedCommands} cmd)`;
}

function activityStatuslineHint(phase: ChatActivityPhase): string {
  return `status=${activityStatuslineState(phase)}`;
}

function activityQueueChipHint(input: Pick<ChatActivityDescriptorInput, "queuedInputs" | "queuedCommands" | "oneShot">): string | undefined {
  if (input.oneShot === true) {
    return undefined;
  }
  const queuedInputs = normalizeQueueCount(input.queuedInputs);
  const queuedCommands = normalizeQueueCount(input.queuedCommands);
  return `queue=${queuedInputs + queuedCommands}/${queuedInputs}next/${queuedCommands}cmd`;
}

function activityStatuslineState(phase: ChatActivityPhase): ChatActivityState {
  switch (phase) {
    case "waiting":
      return "queued";
    case "composing":
      return "streaming";
    case "retrying":
      return "retrying";
    case "blocked":
      return "blocked";
    case "thinking":
    case "tool":
      return "running";
  }
}

function normalizeQueueCount(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.trunc(value));
}

function joinActivityHints(values: readonly (string | undefined)[]): string {
  return values
    .map((value) => compactActivityText(value, 80))
    .filter((value): value is string => value !== undefined && value.length > 0)
    .join(" | ");
}

function compactActivityText(value: string | undefined, maxLength: number): string | undefined {
  const normalized = value
    ?.replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/\|/g, "/")
    .trim();
  if (normalized === undefined || normalized.length === 0) {
    return undefined;
  }
  if (normalized.length <= maxLength) {
    return normalized;
  }
  if (maxLength <= 3) {
    return normalized.slice(0, maxLength);
  }
  return `${normalized.slice(0, maxLength - 3)}...`;
}

function compactActivityFrameText(value: string | undefined, maxLength: number): string | undefined {
  const normalized = value
    ?.replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (normalized === undefined || normalized.length === 0) {
    return undefined;
  }
  if (normalized.length <= maxLength) {
    return normalized;
  }
  if (maxLength <= 3) {
    return normalized.slice(0, maxLength);
  }
  return `${normalized.slice(0, maxLength - 3)}...`;
}
