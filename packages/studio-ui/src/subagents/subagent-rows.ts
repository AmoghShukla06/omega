// A run's subagents as rows: one concern, pure. The tree the trace tree read carries (`subagents`), depth first in the
// order each began, with each row's words: its status (a failed one's exit code or failure code; a child that ends after
// its turn reads "Finished after the turn", one with no end past the follow window "Status unknown since <time>"), its
// profile, how long it ran, and for a refusal its message. With no subagent, the spawn tool calls the run planned that did not run (an
// approval rejected them, or they were refused), from the trace tree's tool calls, and why.

import type { StudioSubagent, StudioSubagentStatus, StudioTraceNode } from "@omega/studio-protocol/client";
import { durationWords } from "../calls/call-words.js";
import { isDecline } from "../interrupts/decline.js";
import { subagentPastFollow, subagentStillRunning, subagentsRunningAt } from "./subagent-running.js";

export const SUBAGENT_STATUS_WORDS: Readonly<Record<StudioSubagentStatus, string>> = {
  running: "Running", finished: "Finished", failed: "Failed", timed_out: "Timed out", cancelled: "Stopped", refused: "Refused",
  interrupted: "Still running when the turn ended"
};

/**
 * Where a row stands against its turn: `after` (no end recorded, within the follow window: running after the turn),
 * `unknown` (no end and past the window, or no start to time it from), `ended-after` (its end is later than the turn's
 * end) or `turn` (as the trace says, nothing about the turn's end).
 */
export type SubagentPhase = "turn" | "after" | "unknown" | "ended-after";

/** What a row reads against: the turn's end (its trace tree's `endedAt`), the clock, and when the tree was read. */
export interface SubagentTimes {
  readonly turnEndedAt: string | null | undefined;
  readonly now: number;
  readonly readAt: number;
}

const ENDED_AFTER_WORDS: Readonly<Record<string, string>> = {
  finished: "Finished after the turn", failed: "Failed after the turn", timed_out: "Timed out after the turn", cancelled: "Stopped after the turn"
};

export function subagentPhase(node: StudioSubagent, times: SubagentTimes | undefined): SubagentPhase {
  if (times === undefined) return "turn";
  if (node.status === "interrupted" && node.endedAt == null) return subagentPastFollow(node, Math.max(times.now, times.readAt)) ? "unknown" : "after";
  const turnEnd = times.turnEndedAt == null ? Number.NaN : Date.parse(times.turnEndedAt);
  const end = node.endedAt == null ? Number.NaN : Date.parse(node.endedAt);
  return Object.hasOwn(ENDED_AFTER_WORDS, node.status) && end > turnEnd ? "ended-after" : "turn";
}

/** A time of day as "9:41:07 AM", the way a person's locale writes it. */
function timeOfDay(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" });
}

/**
 * How a row's status reads: a failed subagent adds the failure code its trace records, else its exit code ("Failed:
 * exit code 1"). Value-free: not its stderr or output. Given `times`, a child that ended after its turn reads "Finished
 * after the turn", one still running after it "Running after the turn ended", and one with no end past the follow
 * window "Status unknown since <time of the read>".
 */
export function subagentStatusWords(node: StudioSubagent, times?: SubagentTimes): string {
  const phase = subagentPhase(node, times);
  if (phase === "after") return SUBAGENT_RUNNING_AFTER_TURN;
  if (phase === "unknown") return `Status unknown since ${timeOfDay(times!.readAt)}`;
  const word = phase === "ended-after" ? ENDED_AFTER_WORDS[node.status]! : SUBAGENT_STATUS_WORDS[node.status];
  if (node.status !== "failed") return word;
  if (node.code !== null) return `${word}: ${node.code}`;
  return node.exitCode === null ? word : `${word}: exit code ${node.exitCode}`;
}

export { subagentStillRunning, subagentsRunningAt };

/** The refusals' messages of the tree, at any depth, each once, in the order they came. */
export function subagentRefusalMessages(tree: readonly StudioSubagent[]): string[] {
  const messages: string[] = [];
  const walk = (nodes: readonly StudioSubagent[]) => {
    for (const node of nodes) {
      const message = node.status === "refused" ? subagentMessageWords(node.message?.trim() ?? "") : "";
      if (message !== "" && !messages.includes(message)) messages.push(message);
      walk(node.children ?? []);
    }
  };
  walk(tree);
  return messages;
}

import { SUBAGENT_SPAWN_TOOLS } from "./spawn-tools.js";
export { SUBAGENT_SPAWN_TOOLS };

/** The spawn tool calls a run planned that did not run, and their reasons, each once, in the order they came. */
export interface SubagentSpawnCallsNotAllowed {
  readonly count: number;
  readonly reasons: readonly string[];
  /** How many of them a person rejected (a spawn's own wait decided "reject" or "respond"), not a missing approval hook or a limit. */
  readonly rejected?: number;
}

/**
 * A recorded refusal or reason as the panel says it: "1 subagents are already running" reads "1 subagent is already
 * running". The rest is as recorded.
 */
export function subagentMessageWords(text: string): string {
  return text.replace(/\b1 subagents are\b/g, "1 subagent is");
}

/** How many characters of one reason the panel keeps. */
const REASON_CHARS = 300;

/** The trace tree's spawn tool calls with status `not-run`, and why each did not run (an approval's reason, or the error). */
export function subagentSpawnCallsNotAllowed(nodes: readonly StudioTraceNode[]): SubagentSpawnCallsNotAllowed {
  let count = 0;
  const reasons: string[] = [];
  for (const node of nodes) {
    if (node.kind !== "tool" || node.call.status !== "not-run" || !SUBAGENT_SPAWN_TOOLS.has(node.call.toolName)) continue;
    count += 1;
    const reason = notRunReason(node.call.error);
    if (reason !== null && !reasons.includes(reason)) reasons.push(reason);
  }
  // A person's rejection is a spawn tool's own wait decided "reject" or "respond"; a call with no approval hook has no wait.
  const rejected = nodes.filter((node) => node.kind === "wait" && node.waitKind === "tool" && isDecline(node.decision) && !node.withdrawn &&
    node.label !== null && SUBAGENT_SPAWN_TOOLS.has(node.label)).length;
  return rejected === 0 ? { count, reasons } : { count, reasons, rejected: Math.min(rejected, count) };
}

/** A call's error as a reason: the `reason` of a rejected approval's answer (`{"approval":"rejected","reason":...}`), a responded one's `response`, else the text. */
function notRunReason(error: string | null): string | null {
  const text = error?.trim() ?? "";
  if (text === "") return null;
  let reason = text;
  if (text.startsWith("{")) {
    try {
      const answer: unknown = JSON.parse(text);
      const own = answerWhy(answer);
      if (typeof own === "string" && own.trim() !== "") reason = own.trim();
    } catch { /* not an answer object: the text is the reason */ }
  }
  const words = subagentMessageWords(reason);
  return words.length > REASON_CHARS ? `${words.slice(0, REASON_CHARS).trimEnd()}…` : words;
}

/** The words that start a line about a spawn that did not start. */
const NOT_STARTED = "Subagent not started:";

/**
 * The first spawn of a turn that did not start, as one plain line ("Subagent not started: <reason>", the reason the
 * trace records; "You rejected the spawn call: <reason>" where a person rejected every such call) and the panel row it names (a refused session's id; none for a spawn call that did not run, which the
 * panel lists without a row). Refused sessions come first, depth first; then the spawn calls that did not run.
 */
export function subagentNotStartedLine(tree: readonly StudioSubagent[], nodes: readonly StudioTraceNode[]):
  { readonly text: string; readonly focus: string | undefined } | undefined {
  const refused = subagentRows(tree).find((row) => row.node.status === "refused")?.node;
  if (refused !== undefined) return { text: notStartedWords(refused.message), focus: refused.sessionId ?? refused.id };
  const calls = subagentSpawnCallsNotAllowed(nodes);
  if (calls.count === 0) return undefined;
  if (subagentRejectedAll(calls)) return { text: rejectedWords(calls.reasons[0]), focus: undefined };
  return { text: notStartedWords(calls.reasons[0] ?? null), focus: undefined };
}

/** A person's rejection as the line says it ("You rejected the spawn call: <reason>"), as the panel and the decided card do. */
function rejectedWords(reason: string | undefined): string {
  return reason === undefined ? "You rejected the spawn call." : `You rejected the spawn call: ${reason}`;
}

/** A recorded reason as the line says it: as recorded when it already starts "Subagent not started:", else after it. */
function notStartedWords(reason: string | null): string {
  const text = subagentMessageWords((reason ?? "").trim().replace(/^Refused:\s*/i, ""));
  if (text === "") return `${NOT_STARTED.slice(0, -1)}.`;
  return text.startsWith(NOT_STARTED) ? text : `${NOT_STARTED} ${text}`;
}

/**
 * A spawn's ask that the trace records as settled without the spawn starting: its own wait (`wait:<interrupt id>`) was
 * rejected or withdrawn. Why: the call's recorded reason (a not-run call's), else "". Undefined while the wait is open or
 * absent, or when it was approved: a call id alone does not settle an ask (ids can repeat within a run).
 */
export function spawnAskNotStarted(nodes: readonly StudioTraceNode[], interruptId: string, callId: string): string | undefined {
  const wait = nodes.find((node) => node.kind === "wait" && node.id === `wait:${interruptId}`);
  if (wait === undefined || wait.kind !== "wait" || !(isDecline(wait.decision) || wait.withdrawn)) return undefined;
  const call = nodes.find((node) => node.kind === "tool" && node.call.callId === callId && node.call.status === "not-run" && SUBAGENT_SPAWN_TOOLS.has(node.call.toolName));
  return call === undefined || call.kind !== "tool" ? "" : notRunReason(call.call.error) ?? "";
}

/**
 * Whether the model planned a second spawn call in the completion that made this one, and it has no tool node yet. Studio
 * asks one approval at a time, so a call queued behind the waiting one is recorded only in the model call's planned tool calls.
 */
export function spawnCallQueued(nodes: readonly StudioTraceNode[], callId: string): boolean {
  const started = new Set(nodes.flatMap((node) => (node.kind === "tool" ? [node.call.callId] : [])));
  const planned = nodes.find((node) => node.kind === "model" && node.call.toolCalls.some((call) => call.id === callId));
  if (planned === undefined || planned.kind !== "model") return false;
  return planned.call.toolCalls.some((call) => call.id !== callId && SUBAGENT_SPAWN_TOOLS.has(call.name) && !started.has(call.id));
}

/** The empty panel's first line: the spawn calls that were not allowed and why, when there were any. */
export function subagentNoneWords(notAllowed: SubagentSpawnCallsNotAllowed | undefined): string {
  if (notAllowed === undefined || notAllowed.count === 0) return "This run started no subagents.";
  const spawnCalls = (count: number) => (count === 1 ? "1 spawn call" : `${count} spawn calls`);
  // Every call a person rejected: say so; it is their own decision, not a setting to change.
  const calls = subagentRejectedAll(notAllowed) ? `You rejected ${spawnCalls(notAllowed.count)}`
    : notAllowed.count === 1 ? "1 spawn call was not allowed" : `${notAllowed.count} spawn calls were not allowed`;
  return notAllowed.reasons.length === 0 ? `No subagent started. ${calls}.` : `No subagent started. ${calls}: ${notAllowed.reasons.join(" ")}`;
}

/** Whether a person rejected every spawn call that did not run (none was refused for a missing hook or a limit). */
export function subagentRejectedAll(notAllowed: SubagentSpawnCallsNotAllowed | undefined): boolean {
  return notAllowed !== undefined && notAllowed.count > 0 && (notAllowed.rejected ?? 0) >= notAllowed.count;
}

export interface SubagentRow {
  readonly depth: number;
  readonly node: StudioSubagent;
  /** The row this one sits under (the session that started it); null for a root. */
  readonly parent: StudioSubagent | null;
}

/** Every node of the tree, each followed by its own spawns, depth first. */
export function subagentRows(tree: readonly StudioSubagent[]): SubagentRow[] {
  const rows: SubagentRow[] = [];
  const walk = (nodes: readonly StudioSubagent[], depth: number, parent: StudioSubagent | null) => {
    for (const node of nodes) {
      rows.push({ depth, node, parent });
      walk(node.children, depth + 1, node);
    }
  };
  walk(tree, 0, null);
  return rows;
}

/**
 * How long a row ran, in words: a refusal did not start. A child with no end when its turn ended (`interrupted`) says
 * how long it had run by then (`turnEndedAt`, the run's end), from its own start; the trace has no later time for it.
 * Given `times`: a child running after its turn says how long so far, one with no end past the follow window "No end
 * recorded", and one that ended after its turn its recorded duration.
 */
export function subagentTookWords(node: StudioSubagent, turnEndedAt?: string | null, times?: SubagentTimes): string {
  const phase = subagentPhase(node, times);
  if (phase === "after") return subagentLiveTookWords(node, times!.now);
  if (phase === "unknown") return "No end recorded";
  if (node.status === "refused") return "Not started";
  if (node.status === "running" && node.durationMs === null) return "Still running";
  if (node.status === "interrupted" && node.durationMs === null) {
    const ran = node.startedAt === null || turnEndedAt == null ? Number.NaN : Date.parse(turnEndedAt) - Date.parse(node.startedAt);
    return Number.isFinite(ran) ? `${durationWords(Math.max(0, ran))} by the turn's end` : durationWords(null);
  }
  return durationWords(node.durationMs);
}

/** A child still running after its turn: its status. */
export const SUBAGENT_RUNNING_AFTER_TURN = "Running after the turn ended";

/**
 * How long a child still running after its turn has run so far, from its own start to `now` ("30 s so far"): the
 * panel ticks it while it follows the child. Without a start, the time is unknown.
 */
export function subagentLiveTookWords(node: Pick<StudioSubagent, "startedAt">, now: number): string {
  const ran = node.startedAt === null ? Number.NaN : now - Date.parse(node.startedAt);
  return Number.isFinite(ran) ? `${durationWords(Math.max(0, ran))} so far` : durationWords(null);
}

/** Whether a row shows the live words: a child running after its turn. */
export function subagentLive(node: StudioSubagent, times: SubagentTimes | undefined): boolean {
  return subagentPhase(node, times) === "after";
}

/** A row's task, or what stands for it when the trace kept none. */
export function subagentTaskWords(node: StudioSubagent): string {
  return node.task ?? "No task recorded";
}

/** How many characters of the parent's task "Started by" keeps. */
const STARTED_BY_TASK_CHARS = 60;

/** Who started a child, in words: the parent's profile and task ("Code reviewer: Review PR 7…"). */
export function subagentStartedByWords(parent: StudioSubagent): string {
  const name = parent.profileName ?? "Unnamed profile";
  if (parent.task === null) return name;
  const task = parent.task.length > STARTED_BY_TASK_CHARS ? `${parent.task.slice(0, STARTED_BY_TASK_CHARS).trimEnd()}…` : parent.task;
  return `${name}: ${task}`;
}

// a responded approval's answer (`{"approval":"responded","response":...}`) carries the reviewer's instruction
// in place of a reason.
/** The why of an approval's answer: its own `reason`, else its own `response` (a respond decision's instruction). */
function answerWhy(answer: unknown): unknown {
  if (answer === null || typeof answer !== "object") return undefined;
  if (Object.hasOwn(answer, "reason")) return (answer as { reason: unknown }).reason;
  return Object.hasOwn(answer, "response") ? (answer as { response: unknown }).response : undefined;
}
