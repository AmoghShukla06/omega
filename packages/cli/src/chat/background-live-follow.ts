import type { ModelProvider, ModelResponse, ModelStreamEvent, ToolResult } from "@omega/core";
import { priceChatTurn } from "./turn-cost.js";
import type {
  ChatBackgroundLiveEvent,
  ChatBackgroundLiveState,
  ChatBackgroundTask,
} from "./background-tasks.js";

export const BACKGROUND_LIVE_FOLLOW_PROTOCOL = "omega-chat-background-follow/v1";
const MAX_LIVE_EVENTS = 256;
const MAX_EVENT_TEXT = 2_000;
/** Streamed text becomes one event per line, or per this many characters of an unbroken line. */
const STREAM_TEXT_CHUNK = 240;

export function createBackgroundLiveState(now = new Date().toISOString()): ChatBackgroundLiveState {
  return {
    startedAt: now,
    events: [],
    nextSequence: 0,
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    costPriced: false,
  };
}

function clip(text: string): string {
  return text.length <= MAX_EVENT_TEXT ? text : `${text.slice(0, MAX_EVENT_TEXT)}…`;
}

function contentText(content: ModelStreamEvent["content"]): string {
  if (content === undefined) return "";
  if (typeof content === "string") return content;
  return content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

function pushLiveEvent(
  task: ChatBackgroundTask,
  kind: ChatBackgroundLiveEvent["kind"],
  text: string,
  at: string,
): void {
  if (task.live === undefined || text.length === 0) return;
  task.live.events.push({ sequence: task.live.nextSequence++, at, kind, text: clip(text) });
  if (task.live.events.length > MAX_LIVE_EVENTS)
    task.live.events.splice(0, task.live.events.length - MAX_LIVE_EVENTS);
}

/** Turn buffered streamed text into an event; with `olderThanMs`, only once it has waited that long. */
export function flushBackgroundLiveText(
  task: ChatBackgroundTask,
  olderThanMs = 0,
  now = Date.now(),
): void {
  const pending = task.live?.pendingText;
  if (pending === undefined || now - Date.parse(pending.at) < olderThanMs) return;
  delete task.live!.pendingText;
  pushLiveEvent(task, pending.kind, pending.text.trimEnd(), pending.at);
}

export function appendBackgroundLiveEvent(
  task: ChatBackgroundTask,
  kind: ChatBackgroundLiveEvent["kind"],
  text: string,
  now = new Date().toISOString(),
): void {
  flushBackgroundLiveText(task);
  pushLiveEvent(task, kind, text, now);
}

/** Token deltas join into one event per line, so a tool call is not pushed out of the ring by a paragraph. */
function appendStreamText(
  task: ChatBackgroundTask,
  kind: "assistant" | "reasoning",
  text: string,
): void {
  const live = task.live;
  if (live === undefined || text.length === 0) return;
  if (live.pendingText !== undefined && live.pendingText.kind !== kind)
    flushBackgroundLiveText(task);
  const now = new Date().toISOString();
  const at = live.pendingText?.at ?? now;
  const joined = `${live.pendingText?.text ?? ""}${text}`;
  delete live.pendingText;
  const cut = joined.lastIndexOf("\n");
  if (cut >= 0) {
    pushLiveEvent(task, kind, joined.slice(0, cut).trimEnd(), at);
    const rest = joined.slice(cut + 1);
    if (rest.length > 0) live.pendingText = { kind, text: rest, at: now };
  } else if (joined.length >= STREAM_TEXT_CHUNK) {
    pushLiveEvent(task, kind, joined, at);
  } else {
    live.pendingText = { kind, text: joined, at };
  }
}

export function recordBackgroundModelEvent(
  task: ChatBackgroundTask,
  event: ModelStreamEvent,
): void {
  switch (event.kind) {
    case "model.stream.started":
      appendBackgroundLiveEvent(task, "status", "model started");
      return;
    case "model.stream.delta": {
      appendStreamText(task, "assistant", contentText(event.content));
      return;
    }
    case "model.stream.reasoning": {
      appendStreamText(task, "reasoning", contentText(event.content));
      return;
    }
    case "model.stream.tool_call": {
      const call = event.toolCall;
      if (call !== undefined) {
        let args = "";
        try {
          args = JSON.stringify(call.arguments);
        } catch {
          args = "{}";
        }
        appendBackgroundLiveEvent(task, "tool_call", `${call.name}(${args})`);
      }
      return;
    }
    case "model.stream.completed":
      appendBackgroundLiveEvent(task, "status", "model completed");
      return;
    case "model.stream.failed":
      appendBackgroundLiveEvent(
        task,
        "status",
        `model failed${event.error === undefined ? "" : `: ${event.error}`}`,
      );
      return;
    case "model.stream.truncated":
      appendBackgroundLiveEvent(task, "status", "model output truncated");
      return;
    default:
      return;
  }
}

export function recordBackgroundToolResult(task: ChatBackgroundTask, result: ToolResult): void {
  appendBackgroundLiveEvent(task, "tool_result", `${result.name} ${result.ok ? "ok" : "failed"}`);
}

export function recordBackgroundUsage(
  task: ChatBackgroundTask,
  usage: ModelResponse["usage"] | undefined,
  provider: ModelProvider,
  model: string,
): void {
  if (task.live === undefined || usage === undefined) return;
  task.live.inputTokens += usage.inputTokens ?? 0;
  task.live.outputTokens += usage.outputTokens ?? 0;
  const priced = priceChatTurn({ providerId: provider.id, usage, model, route: provider.route });
  if (priced?.usd !== undefined) {
    task.live.costUsd += priced.usd;
    task.live.costPriced = true;
  } else if (priced?.unpricedReason !== undefined) {
    task.live.unpricedReason = priced.unpricedReason;
  }
}

export function formatBackgroundLiveNotFound(id: string, json: boolean): string {
  if (json)
    return `${JSON.stringify({ follow: { protocol: BACKGROUND_LIVE_FOLLOW_PROTOCOL, type: "error", id, reason: "not_found" } })}\n`;
  return `\n  No background task or artifact found for ${id}.\n`;
}

export function formatBackgroundLiveHeader(task: ChatBackgroundTask, json: boolean): string {
  const branch =
    task.worktree === undefined
      ? undefined
      : { branch: task.worktree.branch, path: task.worktree.path };
  const value = {
    protocol: BACKGROUND_LIVE_FOLLOW_PROTOCOL,
    type: "start",
    id: task.id,
    status: task.status,
    task: task.task,
    startedAt: task.startedAt,
    ...(branch === undefined ? {} : { branch }),
  };
  if (json) return `${JSON.stringify({ follow: value })}\n`;
  return (
    [
      "",
      `  Following ${task.id} · ${task.target}`,
      `    task      : ${task.task}`,
      ...(branch === undefined
        ? []
        : [`    branch    : ${branch.branch}`, `    worktree  : ${branch.path}`]),
      "    live transcript:",
    ].join("\n") + "\n"
  );
}

export function formatBackgroundLiveEvent(
  taskId: string,
  event: ChatBackgroundLiveEvent,
  json: boolean,
): string {
  if (json) {
    return `${JSON.stringify({ follow: { protocol: BACKGROUND_LIVE_FOLLOW_PROTOCOL, type: "event", id: taskId, event } })}\n`;
  }
  const kind = event.kind === "assistant" ? "assistant" : event.kind.replace("_", " ");
  return `    ${event.at} ${kind.padEnd(10)} ${event.text}\n`;
}

function elapsed(startedAt: string, completedAt?: string, now = Date.now()): string {
  const started = Date.parse(startedAt);
  const end = completedAt === undefined ? now : Date.parse(completedAt);
  const seconds = Math.max(
    0,
    Math.floor((Number.isFinite(started) && Number.isFinite(end) ? end - started : 0) / 1000),
  );
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
}

/** Following stopped (Esc or an interrupt) while the lane keeps running. */
export function formatBackgroundLiveDetached(task: ChatBackgroundTask, json: boolean): string {
  if (json)
    return `${JSON.stringify({ follow: { protocol: BACKGROUND_LIVE_FOLLOW_PROTOCOL, type: "detached", id: task.id, status: task.status } })}\n`;
  return `    stopped following ${task.id}; it is still ${task.status} · /task ${task.id} --follow resumes\n`;
}

export function formatBackgroundLiveSummary(
  task: ChatBackgroundTask,
  json: boolean,
  now = Date.now(),
): string {
  const live = task.live;
  const inputTokens = live?.inputTokens ?? 0;
  const outputTokens = live?.outputTokens ?? 0;
  const cost =
    live?.costPriced === true
      ? `$${(live.costUsd ?? 0).toFixed(4)}`
      : `unpriced${live?.unpricedReason === undefined ? "" : ` (${live.unpricedReason})`}`;
  const value = {
    protocol: BACKGROUND_LIVE_FOLLOW_PROTOCOL,
    type: "end",
    id: task.id,
    status: task.status,
    elapsed: elapsed(task.startedAt, task.completedAt, now),
    inputTokens,
    outputTokens,
    cost,
    ...(task.error === undefined ? {} : { error: task.error }),
  };
  if (json) return `${JSON.stringify({ follow: value })}\n`;
  return [
    `    ${task.status} · elapsed ${value.elapsed} · tokens ${inputTokens} in / ${outputTokens} out · cost ${cost}`,
    "",
  ].join("\n");
}

export function liveEventCursor(task: ChatBackgroundTask): number {
  return task.live?.nextSequence ?? 0;
}
