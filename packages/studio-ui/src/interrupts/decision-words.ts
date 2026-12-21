// The decision panel's words and server answers: one concern, pure. A server problem path (`$.plan`,
// `$.items[0].sku`) becomes the form field's pointer (`/plan`, `/items/0/sku`); a refusal becomes the line the
// panel shows; a decision becomes "Approved" or "Answered" in the already-decided note; and a card that cannot be
// decided while the entry's file does not load says what brings its buttons back.

import type { StudioAnswerProblem, StudioCaller, StudioInterrupt, StudioInterruptResolution } from "@omega/studio-protocol/client";
import { StudioClientError } from "@omega/studio-protocol/client";
import { personWords } from "../connection/caller-words.js";

/**
 * What a decision is on: its step's label (else id); for a wait lifted from an embedded child, "Parent › child", the
 * child as {@link childStepName} names it.
 */
export function decisionName(interrupt: StudioInterrupt): string {
  return decisionTitle(interrupt, interrupt.label ?? interrupt.nodeId);
}

/**
 * A decision card's asker: `parent` (the step's name as the story shows it) alone, or "Parent › child" for a wait
 * lifted from an embedded child, the child named as {@link childStepName} names it.
 */
export function decisionTitle(interrupt: StudioInterrupt, parent: string): string {
  const child = childStepName(interrupt);
  return child === undefined ? parent : `${parent} › ${child}`;
}

/**
 * A lifted wait's child step by its label, else the last segment of its namespaced id; a breakpoint's child by its label,
 * else every segment after the parent's, joined " › "; undefined for any other.
 */
export function childStepName(interrupt: StudioInterrupt): string | undefined {
  const childNodeId = Object.hasOwn(interrupt, "childNodeId") ? interrupt.childNodeId : undefined;
  if (typeof childNodeId !== "string" || childNodeId === "") return undefined;
  const childLabel = Object.hasOwn(interrupt, "childLabel") ? interrupt.childLabel : undefined;
  if (typeof childLabel === "string" && childLabel !== "") return childLabel;
  const segments = childNodeId.split(":");
  return interrupt.kind === "breakpoint" && segments.length > 1 ? segments.slice(1).join(" › ") : segments.at(-1);
}

/** `$.plan` → `/plan`, `$.items[0].sku` → `/items/0/sku`, `$` → `` (the answer itself). */
export function pointerOfPath(path: string): string {
  if (!path.startsWith("$")) return path;
  return path.slice(1).replace(/\[(\d+)\]/g, ".$1").split(".").filter(Boolean).map((part) => `/${part}`).join("");
}

/** The problems a 422 `invalid_answer` names, by field pointer. */
export function answerProblemsOf(error: unknown): ReadonlyMap<string, string> | undefined {
  if (!(error instanceof StudioClientError) || error.code !== "invalid_answer") return undefined;
  const problems = (error.details?.problems ?? []) as StudioAnswerProblem[];
  return new Map(problems.map((problem) => [pointerOfPath(problem.path), `${problem.path} ${problem.message}`]));
}

/** How an interrupt was decided, from a resolution or from the 409 another decision's winner caused. */
export function decidedFrom(error: unknown): StudioInterruptResolution | undefined {
  if (!(error instanceof StudioClientError) || error.code !== "interrupt_already_resolved") return undefined;
  const details = error.details ?? {};
  const text = (value: unknown) => (typeof value === "string" ? value : null);
  const decision = text(details.decision);
  const receiptId = text(details.receiptId);
  if (decision === null || receiptId === null) return undefined;
  return {
    decision: decision as StudioInterruptResolution["decision"], reason: text(details.reason), answer: null,
    actor: text(details.actor) ?? "someone", resolvedAt: text(details.resolvedAt) ?? "", receiptId
  };
}

/** The runtime's words when a step gives no reason of its own: they say nothing a card's header does not. */
const GENERIC_REASONS: ReadonlySet<string> = new Set(["Workflow approval is required.", "Workflow is waiting for external input."]);

/**
 * The reason an approval or a wait step gives, in its own words ("Check the answer before it goes out."), shown on its
 * card; none for a tool call (its reason is the tool's tag) or when the step gave none (the runtime's generic words).
 */
export function stepReason(interrupt: { readonly kind: string; readonly reason: string }): string | undefined {
  if (interrupt.kind !== "approval" && interrupt.kind !== "wait") return undefined;
  const reason = interrupt.reason.trim();
  return reason === "" || GENERIC_REASONS.has(reason) ? undefined : reason;
}

/** The runtime's words for a tool call that asks with no reason of its own, and a tool's tag (an older server's reason). */
const GENERIC_TOOL_REASONS: ReadonlySet<string> = new Set([
  "Tool approval is required.", "Tool approval is required, but no approval handler is configured.", "destructive", "writes", "read-only"
]);

/**
 * the reason a tool call asks, as the API lists it (the tool's approval `reason`: "Refunds move money."), shown on
 * its card; none for any other kind, or when the tool gave none (the runtime's generic words, or its tag).
 */
export function toolReason(interrupt: { readonly kind: string; readonly reason: string }): string | undefined {
  if (interrupt.kind !== "tool") return undefined;
  const reason = typeof interrupt.reason === "string" ? interrupt.reason.trim() : "";
  return reason === "" || GENERIC_TOOL_REASONS.has(reason) ? undefined : reason;
}

/** Whether an approval gates a handoff route: Core waits for it under `handoff:<edge id>`. */
export function isHandoffGate(interrupt: Pick<StudioInterrupt, "kind" | "key">): boolean {
  return interrupt.kind === "approval" && interrupt.key.startsWith("handoff:");
}

/**
 * why a handoff gate offers Approve and Reject only, with the agents' names ("from Triage to Security"); `from`
 * is undefined when neither the graph nor the run names the agent the handoff comes from.
 */
export function handoffWords(from: string | undefined, to: string): string {
  return `Approve to pass this exact handoff ${from === undefined ? "" : `from ${from} `}to ${to}, or reject to stop it. Edits and instructions do not apply to handoffs.`;
}

/**
 * What an approval's or a wait's card says in place of its buttons while the entry's file does not load: omega dev
 * carries such a decision on through the entry's code, so they come back as soon as `file` (the file the cause card
 * names) loads. A tool call's card never says it: its decision goes to the run's attempt that waits for it.
 */
export function decisionBackWords(kind: "approval" | "wait", file: string): string {
  return kind === "wait" ? `Send answer comes back as soon as ${file} loads.` : `Approve and Reject come back as soon as ${file} loads.`;
}

const DECISION_WORD = { approve: "Approved", reject: "Rejected", answer: "Answered", continue: "Continued", respond: "Declined with an instruction" } as const;

/**
 * Who decided, in words, from the decision's receipt actor: this machine's person is "you", a deployment's access token
 * "the access token", a schedule "a schedule", a signed-in user by their bare id (callerActorWords: the signed-in caller as
 * "Name (id)"); anything else as recorded.
 */
export function actorWords(actor: string): string {
  return callerActorWords(actor, null);
}

/** actorWords, with the signed-in caller (info.caller) so a record of their own reads "Name (id)". */
export function callerActorWords(actor: string, caller: StudioCaller | null | undefined): string {
  if (actor === "local") return "you";
  if (actor === "token") return "the access token";
  if (actor === "cron") return "a schedule";
  return actor.startsWith("user:") && actor.length > 5 ? personWords(actor.slice(5), caller) : actor;
}

/** "Decided by you at 10:04: Approved"; the server's local actor is the person using this Studio. */
export function decidedLine(resolution: StudioInterruptResolution): string {
  const at = Date.parse(resolution.resolvedAt);
  const time = Number.isFinite(at) ? ` at ${new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : "";
  return `Decided by ${actorWords(resolution.actor)}${time}: ${DECISION_WORD[resolution.decision]}`;
}

export function problemText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The most characters of a tool's question the card shows. */
export const MAX_QUESTION_CHARACTERS = 600;
/** The most characters of a tool's question the waiting list shows. */
export const MAX_WAITING_QUESTION_CHARACTERS = 80;
/** The most fields of a tool's question payload the card lists beneath the question, and the most characters of each value. */
const MAX_QUESTION_FIELDS = 6;
const MAX_FIELD_CHARACTERS = 80;

/** What a tool step asked with workflowInterrupt(), as the card shows it. */
export interface ToolInterruptAsk {
  /** The question in words, or the payload as indented JSON (`json` true), cut to MAX_QUESTION_CHARACTERS. */
  readonly question: string;
  readonly json: boolean;
  /** The payload's other fields, key and value as compact text, beside a question read from an object. */
  readonly fields: readonly (readonly [key: string, value: string])[];
  /** How many more fields the payload has than `fields` lists. */
  readonly moreFields: number;
}

/** Text cut to `most` characters, the last one an ellipsis when cut. */
export function cutText(text: string, most: number): string {
  const characters = Array.from(text);
  return characters.length <= most ? text : `${characters.slice(0, most - 1).join("")}…`;
}

/** Whether a wait was raised by workflowInterrupt() inside a tool step: its key ends `:interrupt:<n>`. */
export function isToolInterruptWait(interrupt: Pick<StudioInterrupt, "kind" | "key">): boolean {
  return interrupt.kind === "wait" && /:interrupt:\d+$/.test(interrupt.key);
}

/** A field's value as compact text: a string as it is, a list of plain values joined by commas, anything else as JSON. */
function compactValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value.every((item) => ["string", "number", "boolean"].includes(typeof item))) return value.map(String).join(", ");
  return JSON.stringify(value) ?? String(value);
}

/**
 * What a tool step asked with workflowInterrupt(): a string payload as it is; an object with an own string `question`
 * (else `ask`) field as that text, its other fields listed beneath; any other value as indented JSON. Only a wait whose
 * key ends `:interrupt:<n>` carries one; an ordinary wait's input is what led to it, which "What led here" quotes.
 */
export function toolInterruptAsk(interrupt: Pick<StudioInterrupt, "kind" | "key" | "input">): ToolInterruptAsk | undefined {
  const input: unknown = interrupt.input;
  if (!isToolInterruptWait(interrupt) || input === null || input === undefined) return undefined;
  if (typeof input === "string") return { question: cutText(input, MAX_QUESTION_CHARACTERS), json: false, fields: [], moreFields: 0 };
  if (typeof input === "object" && !Array.isArray(input)) {
    const record = input as Record<string, unknown>;
    const named = ["question", "ask"].find((key) => Object.hasOwn(record, key) && typeof record[key] === "string" && record[key].trim() !== "");
    if (named !== undefined) {
      const rest = Object.keys(record).filter((key) => key !== named);
      return {
        question: cutText(record[named] as string, MAX_QUESTION_CHARACTERS), json: false,
        fields: rest.slice(0, MAX_QUESTION_FIELDS).map((key) => [cutText(key, MAX_FIELD_CHARACTERS), cutText(compactValue(record[key]), MAX_FIELD_CHARACTERS)] as const),
        moreFields: Math.max(0, rest.length - MAX_QUESTION_FIELDS)
      };
    }
  }
  const text = JSON.stringify(input, null, 2);
  return text === undefined ? undefined : { question: cutText(text, MAX_QUESTION_CHARACTERS), json: true, fields: [], moreFields: 0 };
}

/** A tool step's question as one line for the waiting list, cut to MAX_WAITING_QUESTION_CHARACTERS; none for a JSON payload. */
export function waitingQuestion(interrupt: Pick<StudioInterrupt, "kind" | "key" | "input">): string | undefined {
  const ask = toolInterruptAsk(interrupt);
  if (ask === undefined || ask.json) return undefined;
  const line = ask.question.replace(/\s+/g, " ").trim();
  return line === "" ? undefined : cutText(line, MAX_WAITING_QUESTION_CHARACTERS);
}
