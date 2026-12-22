// The one run record (omega.run-record/v1): one concern, pure. Every surface that shows a run (the CLI, Studio, omega
// serve's run list and detail, the EE daemon through the vendored Core, and the Console's chat Details, Runs, run page and
// Usage) renders this record and works out none of its figures again, so one run shows one number for its steps, tokens,
// cost and status everywhere. `deriveRunRecord(run, events, facts)` folds a run and its event log into the record;
// `deriveThreadTotals(threadId, records)` adds a chat's run records up. Every figure carries its scope: a chat's figure is
// a separate object (`ThreadTotalsV1`) from a run's.
//
// Steps. An agent action is a tool call (one gated by an approval included) or a sub-agent call. Model calls, the run's
// own start and end notes and system notes are not steps. A step that timed out is failed and also counted in `timedOut`.
// A terminal record (done, failed, stopped, refused) has no running or waiting step: a call it left unfinished counts as
// failed.
//
// Cost. A run's cost is present only when every model call it recorded was priced; absent means no figure is known, and
// is not a 0. It is the live meter (each call's tokens at the price Studio had when it recorded the call), summed in whole
// picodollars and written as an exact decimal string. `billed` comes only from a host that has a billed figure.
//
// Status and refusal. The status comes from the run's own status and the refusal or control facts, not from a page's
// guess. A refusal sets the status by its kind: `policy` (a person or a policy said no) is `refused`, `limit` (a key, spend
// or budget cap) is `stopped`, anything else (`setup`: a model unavailable, a gateway 402) is `failed` with the refusal as
// its cause. A run Core refused (run status `refused`) is `refused` whatever its kind, with the runner's envelope. With a
// refusal, `statusReason` is the refusal's code; else it is a closed lowercase word.
//
// Browser-safe: no Node or `@omega/core` imports.

import type { StudioJsonSchema } from "./conformance/json-schema.js";
import type { JsonObject } from "./json.js";
import { STUDIO_PICO_PER_USD, studioCostPico } from "./prices.js";

/** The record's schema identity. */
export const RUN_RECORD_SCHEMA = "omega.run-record/v1";
/** A chat's totals' schema identity. */
export const THREAD_TOTALS_SCHEMA = "omega.thread-totals/v1";

/** A run record's status: snake_case words; the labels a person reads are each UI's. */
export type RunRecordStatus = "queued" | "running" | "waiting_approval" | "paused" | "interrupted" | "done" | "failed" | "stopped" | "refused";
/** Every run record status. */
export const RUN_RECORD_STATUSES: readonly RunRecordStatus[] = ["queued", "running", "waiting_approval", "paused", "interrupted", "done", "failed", "stopped", "refused"];
/** The statuses a run does not leave: a surface shows no pending or running word for them. */
export const RUN_RECORD_TERMINAL_STATUSES: readonly RunRecordStatus[] = ["done", "failed", "stopped", "refused"];

/** What ran. Core and Studio know `chat-turn` (a run on a thread) and `workflow`; a host may name its own. */
export type RunRecordKind = "chat-turn" | "workflow" | "orchestration-script" | "agent-session" | "schedule" | "channel" | (string & {});
/** Where the run came from. A schedule or a channel is a source, not a kind. */
export type RunRecordSource = "cli" | "studio" | "console" | "api" | "channel" | "schedule";
/** Every run record source. */
export const RUN_RECORD_SOURCES: readonly RunRecordSource[] = ["cli", "studio", "console", "api", "channel", "schedule"];

/**
 * The closed lowercase words `statusReason` takes when the record carries no refusal (with a refusal it is the refusal's
 * code). `cancelled_by_user`: a person pressed Stop; `stopped_by_operator`: an operator stopped it;
 * `deployment_emergency_stop`: the deployment's emergency stop; `computer_stopped`: the computer under a working turn
 * stopped; `worker_exited`: the attempt running it went away (Continue finishes it); `timed_out`: a step timed out;
 * `model_unavailable`: the model was not available; `step_limit`: the run reached its step limit; `superseded`,
 * `multitask_interrupted`, `studio_restarted`: Studio cancelled it (a decision carried on in a new run, a new turn
 * interrupted it, Studio restarted before it started).
 */
export const RUN_RECORD_STATUS_REASONS = [
  "cancelled_by_user", "stopped_by_operator", "deployment_emergency_stop", "computer_stopped", "worker_exited", "timed_out",
  "model_unavailable", "step_limit", "superseded", "multitask_interrupted", "studio_restarted"
] as const;
/** A closed status reason word. */
export type RunRecordStatusReason = (typeof RUN_RECORD_STATUS_REASONS)[number];

/** Why a refusal happened: a person's or a policy's decision, the setup (key, model, contract), or a cap. */
export type RefusalKind = "policy" | "setup" | "limit" | (string & {});

/**
 * A refusal: what said no, why, and what to do next. It mirrors Core's refusal envelope (`{ kind, code, cause, next, docs?,
 * retryable? }`), which this base of Core does not carry; Core's own `WorkflowRefusal` holds only its `kind`
 * (`policy` | `setup`). `code` is an upper-case word with its area as prefix (`APPROVAL_`, `KEY_`, `SPEND_`, `BUDGET_`,
 * `MODEL_`, `RELAY_`, `RUN_`, `TEAM_` for multiagent).
 */
export interface RefusalEnvelope {
  /** What said no: `policy`, `setup` or `limit`. */
  readonly kind: RefusalKind;
  /** The refusal's upper-case code (`APPROVAL_DENIED`); a record's `statusReason` equals it. */
  readonly code: string;
  /** What happened, in words a person reads. */
  readonly cause: string;
  /** What to do next. */
  readonly next: string;
  /** A page that says more. */
  readonly docs?: string;
  /** Whether starting the run again, as it was, can succeed. */
  readonly retryable?: boolean;
}

/** The refusal codes Core names, with their kind, words and whether starting again can help. */
export const RUN_RECORD_REFUSAL_CODES: Readonly<Record<string, Omit<RefusalEnvelope, "code">>> = {
  APPROVAL_DENIED: { kind: "policy", cause: "A person denied the approval this run asked for.", next: "Change the request or ask for approval again, then start a new run.", retryable: false },
  KEY_CAP_REACHED: { kind: "limit", cause: "The key's spend cap was reached.", next: "Raise the key's cap or use another key, then start the run again.", retryable: false },
  SPEND_CAP_REACHED: { kind: "limit", cause: "The spend cap was reached.", next: "Raise the spend cap, then start the run again.", retryable: false },
  BUDGET_GUARD_LIMIT: { kind: "limit", cause: "The run's budget guard stopped it at its limit.", next: "Raise the budget guard's limit, then start the run again.", retryable: false },
  MODEL_UNAVAILABLE: { kind: "setup", cause: "The model was not available for this run.", next: "Choose an available model or configure its credentials, then start the run again.", retryable: true },
  MODEL_REFUSED: { kind: "policy", cause: "The run stopped on a model response its policy refused.", next: "Change the agent's tools or policy, then start the run again.", retryable: false },
  RELAY_PAYMENT_REQUIRED: { kind: "setup", cause: "The model relay refused the call with payment required (HTTP 402).", next: "Add credits or raise the cap on the relay, then start the run again.", retryable: false },
  RUN_POLICY_REFUSED: { kind: "policy", cause: "A policy refused the run.", next: "Check the agent's policy and guardrails, then start the run again.", retryable: false },
  RUN_SETUP_REFUSED: { kind: "setup", cause: "The run's setup was refused (a key, model, contract or guardrail configuration).", next: "Fix the setup the run named, then start the run again.", retryable: false },
  TEAM_SUBAGENT_DEPTH_LIMIT: { kind: "policy", cause: "A sub-agent was refused: the team reached its depth limit.", next: "Raise the sub-agent depth limit or split the task, then start the run again.", retryable: false },
  TEAM_SUBAGENT_CONCURRENCY_LIMIT: { kind: "policy", cause: "A sub-agent was refused: the team reached its concurrency limit.", next: "Raise the sub-agent concurrency limit, then start the run again.", retryable: true }
};

/** Who took a control action or made a decision: a closed set. */
export type RunRecordActorKind = "user" | "operator" | "system" | "schedule";
/** Every actor kind. */
export const RUN_RECORD_ACTOR_KINDS: readonly RunRecordActorKind[] = ["user", "operator", "system", "schedule"];
/** The longest actor display name a record carries. */
export const RUN_RECORD_ACTOR_DISPLAY_MAX = 64;

/** Who took a control action or made a decision. */
export interface RunRecordActor {
  readonly kind: RunRecordActorKind;
  /** A short display name: not an email, a token or a path (`runRecordActorDisplay` puts the kind's own word in its place). */
  readonly display: string;
}

const TOKEN_LIKE = /^(?:sk|pk|rk|ghp|gho|ghs|xox[abpr]|omega|bearer|api)[-_]|^[A-Za-z0-9+/_=-]{24,}$/i;

/**
 * A display name a record may carry: trimmed, one line, at most `RUN_RECORD_ACTOR_DISPLAY_MAX` characters. A value that is an
 * email, looks like a token or key, or is a path (it has `/`, `\\` or starts with `~`) is not shown: the actor's kind is.
 */
export function runRecordActorDisplay(kind: RunRecordActorKind, display: unknown): string {
  const text = typeof display === "string" ? display.replace(/[\p{C}\s]+/gu, " ").trim() : "";
  if (text === "" || text.includes("@") || text.includes("/") || text.includes("\\") || text.startsWith("~") || TOKEN_LIKE.test(text)) return kind;
  const chars = [...text];
  return chars.length > RUN_RECORD_ACTOR_DISPLAY_MAX ? chars.slice(0, RUN_RECORD_ACTOR_DISPLAY_MAX).join("") : text;
}

/** Whether a word is one `statusReason` may carry: a closed word, or a refusal code's shape. */
export function isRunRecordStatusReason(word: unknown): boolean {
  return typeof word === "string" && ((RUN_RECORD_STATUS_REASONS as readonly string[]).includes(word) || /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/.test(word));
}

function actorOf(actor: { readonly kind?: unknown; readonly display?: unknown } | undefined, fallback: RunRecordActorKind): RunRecordActor {
  const kind = (RUN_RECORD_ACTOR_KINDS as readonly unknown[]).includes(own(actor, "kind")) ? own(actor, "kind") as RunRecordActorKind : fallback;
  return { kind, display: runRecordActorDisplay(kind, own(actor, "display")) };
}

/** The run's last control action. */
export interface RunRecordControl {
  readonly action: "stop" | "pause" | "resume" | "cancel";
  readonly actor: RunRecordActor;
  /** A closed word (e.g. `deployment_emergency_stop`, `superseded`). */
  readonly reason?: string;
  readonly at: string;
}

/** Approvals the run asked for. `waiting` is `steps.waitingApproval`, exactly. */
export interface RunRecordApprovals {
  readonly waiting: number;
  readonly lastDecision?: { readonly decision: "approved" | "denied"; readonly actor: RunRecordActor; readonly at: string };
}

/** Agent actions: tool calls (approval-gated ones included) and sub-agent calls. `total` is the sum of the other four buckets; `timedOut` is inside `failed`. */
export interface RunRecordSteps {
  readonly total: number;
  readonly finished: number;
  readonly failed: number;
  readonly running: number;
  readonly waitingApproval: number;
  readonly timedOut: number;
}

/** Tokens over the model calls that reported usage. `output` includes thinking tokens (billed at the output rate), so `input + output = total`. */
export interface RunRecordTokens {
  readonly input: number;
  readonly output: number;
  readonly cacheRead?: number;
  readonly cacheWrite?: number;
  readonly total: number;
  /** Model calls that reported no usage, when there are any. */
  readonly usageUnknownCalls?: number;
}

/** A run's cost: exact decimal USD. Absent from the record when no figure is known. */
export interface RunRecordCost {
  readonly scope: "run";
  readonly basis: "live_meter" | "billed";
  readonly amount: string;
  readonly currency: "USD";
  readonly pricedAt?: string;
}

/** One run, as every surface shows it. */
export interface RunRecordV1 {
  readonly schema: typeof RUN_RECORD_SCHEMA;
  readonly runId: string;
  readonly kind: RunRecordKind;
  readonly source: RunRecordSource;
  /** What the person asked, cut to one line. */
  readonly title: string;
  readonly agent?: { readonly id: string; readonly name: string };
  readonly threadId?: string;
  /** 1-based within the thread. */
  readonly turnIndex?: number;
  readonly lineage?: { readonly parentRunId?: string; readonly retryOf?: string; readonly forkOf?: string; readonly resumedFromCheckpoint?: string };
  readonly status: RunRecordStatus;
  /** A closed word (`RUN_RECORD_STATUS_REASONS`), or the refusal's code when the record carries a refusal. */
  readonly statusReason?: string;
  readonly times: { readonly createdAt: string; readonly startedAt?: string; readonly endedAt?: string; readonly durationMs?: number };
  readonly model?: { readonly requested?: string; readonly effective?: string; readonly provider?: string };
  readonly steps: RunRecordSteps;
  readonly tokens?: RunRecordTokens;
  readonly cost?: RunRecordCost;
  readonly memory?: { readonly writes: number; readonly erases: number };
  readonly evidence?: { readonly state: "verified" | "unverified" | "abstained" | "not_checked"; readonly reason?: string };
  /** The `PromotionDecision.id` the caller recorded for this run. Omega does not set or check it, so it does not prove a decision. */
  readonly promotionDecisionId?: string;
  /** On a refused run, and on a failed or stopped one whose cause was a refusal. */
  readonly refusal?: RefusalEnvelope;
  readonly control?: RunRecordControl;
  readonly approvals?: RunRecordApprovals;
}

/** A chat's numbers: its run records added up. Only for a chat or thread view; a run's figures are on its record. */
export interface ThreadTotalsV1 {
  readonly schema: typeof THREAD_TOTALS_SCHEMA;
  readonly threadId: string;
  /** How many run records the thread has. */
  readonly runs: number;
  readonly tokens?: { readonly total: number };
  readonly cost?: { readonly scope: "thread"; readonly basis: "live_meter" | "billed"; readonly amount: string; readonly currency: "USD" };
}

/**
 * The run as deriveRunRecord reads it: the fields of a Studio run view (`StudioRunView`) it uses, all a host needs to give.
 * `status` is the status every view shows (`studioShownRunStatus`: `waiting` while a tool call waits for a person).
 */
export interface RunRecordRun {
  readonly id: string;
  readonly workflowId: string;
  readonly status: string;
  readonly createdAt: string;
  readonly updatedAt?: string;
  readonly startedAt?: string | null;
  readonly endedAt?: string | null;
  readonly threadId?: string | null;
  readonly entryId?: string | null;
  readonly steps?: ReadonlyArray<{ readonly nodeId?: string; readonly kind?: string; readonly status?: string; readonly input?: unknown; readonly metadata?: unknown }>;
  readonly metadata?: JsonObject;
  readonly model?: { readonly requested?: string; readonly effective?: string };
  readonly lineage?: { readonly relation?: string; readonly parentRunId?: string };
  readonly startedBy?: { readonly kind?: string; readonly via?: string };
  readonly policy?: { readonly rerunOf?: string | null; readonly cancellationReason?: string };
  readonly stopReason?: { readonly kind?: string };
}

/** A pause that waits on a person, as the host's interrupt store holds it (`StudioInterrupt` has these fields). */
export interface RunRecordInterrupt {
  readonly kind: string;
  readonly status: string;
  /** A `tool` interrupt's call id (`StudioInterrupt.tool.callId`). */
  readonly callId?: string;
  readonly createdAt?: string;
  readonly resolution?: { readonly decision: string; readonly actor: string; readonly resolvedAt: string } | null;
}

/** What the host knows beside the run and its events. Each one given wins over what the run says. */
export interface RunRecordFacts {
  readonly kind?: RunRecordKind;
  readonly source?: RunRecordSource;
  readonly title?: string;
  readonly agent?: { readonly id: string; readonly name: string };
  readonly turnIndex?: number;
  /** The run's pauses for a person: tool approvals and approval steps waiting, and the decisions made. */
  readonly interrupts?: readonly RunRecordInterrupt[];
  /** The last control action (a Stop, an operator's or the deployment's emergency stop). */
  readonly control?: RunRecordControl;
  /** A refusal the host recorded (a cap, a relay 402, a deny); its code fills the words from `RUN_RECORD_REFUSAL_CODES` when they are left out. */
  readonly refusal?: Pick<RefusalEnvelope, "kind" | "code"> & Partial<RefusalEnvelope>;
  /** Why an interrupted run stopped (`computer_stopped`). */
  readonly interruption?: RunRecordStatusReason;
  /** A billed figure the host has; it replaces the live meter. */
  readonly cost?: Omit<RunRecordCost, "scope" | "currency">;
  readonly memory?: RunRecordV1["memory"];
  readonly evidence?: RunRecordV1["evidence"];
  /** The `PromotionDecision.id` to show on the record; without it, the run's own metadata or events are read. */
  readonly promotionDecisionId?: string;
}

/** An event as a log row (`{ seq, event }`, seq order) or bare (in the order recorded). */
export type RunRecordEvent = JsonObject | { readonly seq: number; readonly event: JsonObject };

const TITLE_CHARS = 120;
const LIVE = new Set<RunRecordStatus>(["queued", "running", "waiting_approval"]);
const STATUS_OF: Readonly<Record<string, RunRecordStatus>> = {
  queued: "queued", running: "running", starting: "running", waiting: "waiting_approval", paused: "paused", interrupted: "interrupted",
  succeeded: "done", failed: "failed", cancelled: "stopped", refused: "refused"
};
const CANCELLATION_REASON: Readonly<Record<string, RunRecordStatusReason>> = {
  superseded: "superseded", interrupted: "multitask_interrupted", studio_restart_before_start: "studio_restarted", studio_restart_queued: "studio_restarted"
};

function own(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null || !Object.hasOwn(value, key)) return undefined;
  const field = Object.getOwnPropertyDescriptor(value, key);
  return field !== undefined && Object.hasOwn(field, "value") ? field.value : undefined;
}
/** A table's own entry for a key a caller sent: an inherited name (`constructor`, `__proto__`) finds nothing. */
function ownEntry<T>(table: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(table, key) ? (own(table, key) as T) : undefined;
}
const str = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);
const count = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0);

function eventsInOrder(events: readonly RunRecordEvent[]): JsonObject[] {
  const rows = events.map((item, index) => {
    const seq = own(item, "seq"), event = own(item, "event");
    return typeof seq === "number" && typeof event === "object" && event !== null ? { order: seq, event: event as JsonObject } : { order: index, event: item as JsonObject };
  });
  const at = (event: JsonObject) => { const time = Date.parse(String(own(event, "timestamp"))); return Number.isFinite(time) ? time : 0; };
  const logged = events.length > 0 && events.every((item) => typeof own(item, "seq") === "number");
  // Log rows in seq order; bare events by their time, then as given, so the order a caller passed them in changes nothing.
  return rows.sort((a, b) => (logged ? a.order - b.order : at(a.event) - at(b.event) || a.order - b.order)).map((row) => row.event);
}

/** Whole picodollars as an exact decimal USD string ("0.0048", "1"). */
function usdOf(pico: bigint): string {
  const scale = BigInt(STUDIO_PICO_PER_USD);
  const whole = pico / scale, fraction = (pico % scale).toString().padStart(12, "0").replace(/0+$/, "");
  return fraction === "" ? whole.toString() : `${whole}.${fraction}`;
}
function picoOf(amount: string): bigint | undefined {
  const match = /^(\d+)(?:\.(\d{1,12}))?$/.exec(amount);
  if (match === null) return undefined;
  return BigInt(match[1]!) * BigInt(STUDIO_PICO_PER_USD) + BigInt((match[2] ?? "").padEnd(12, "0"));
}

function textOf(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    for (const part of value) { const text = own(part, "type") === "text" ? str(own(part, "text")) : undefined; if (text !== undefined) return text; }
    return undefined;
  }
  if (typeof value === "object" && value !== null) {
    for (const key of ["message", "question", "prompt", "input", "text", "query", "content"]) {
      const text = textOf(own(value, key));
      if (text !== undefined && text.trim() !== "") return text;
    }
  }
  return undefined;
}
function oneLine(text: string): string {
  const line = text.split(/\r?\n/).map((part) => part.trim()).find((part) => part !== "") ?? "";
  const chars = [...line];
  return chars.length > TITLE_CHARS ? `${chars.slice(0, TITLE_CHARS - 1).join("")}…` : line;
}

interface Action { finished: boolean; failed: boolean; timedOut: boolean; started: boolean }

function foldSteps(events: readonly JsonObject[], interrupts: readonly RunRecordInterrupt[], status: RunRecordStatus): RunRecordSteps {
  const tools = new Map<string, Action>(), subs = new Map<string, Action>();
  let refusedSpawns = 0;
  for (const event of events) {
    const kind = own(event, "kind"), metadata = own(event, "metadata");
    if (kind === "studio.tool.started" || kind === "studio.tool.progress" || kind === "studio.tool.finished") {
      const call = own(metadata, "toolCall"), callId = str(own(call, "callId"));
      if (callId === undefined) continue;
      const action = tools.get(callId) ?? { finished: false, failed: false, timedOut: false, started: false };
      action.started = true;
      if (kind === "studio.tool.finished") {
        const ok = own(call, "ok") === true && own(call, "ran") !== false;
        action.finished = ok; action.failed = !ok;
      }
      tools.set(callId, action);
    } else if (kind === "studio.subagent") {
      const phase = own(metadata, "phase");
      if (phase === "refused") { refusedSpawns += 1; continue; }
      const id = str(own(metadata, "subagentRunId")) ?? str(own(metadata, "sessionId"));
      if (id === undefined) continue;
      const action = subs.get(id) ?? { finished: false, failed: false, timedOut: false, started: true };
      if (phase === "finished") { action.finished = true; action.failed = false; }
      else if (phase === "failed" || phase === "cancelled" || phase === "timed_out") { action.failed = true; action.finished = false; action.timedOut = phase === "timed_out"; }
      subs.set(id, action);
    }
  }
  const live = LIVE.has(status);
  let finished = 0, failed = refusedSpawns, running = 0, waitingApproval = 0, timedOut = 0;
  for (const action of [...tools.values(), ...subs.values()]) {
    if (action.finished) finished += 1;
    else if (action.failed) { failed += 1; if (action.timedOut) timedOut += 1; }
    else if (live) running += 1;
    else failed += 1;
  }
  // A pending approval gates an action that has not run: a tool call (its call id has no events) or an approval step's action.
  for (const wait of interrupts) {
    if (wait.status !== "pending" || (wait.kind !== "tool" && wait.kind !== "approval")) continue;
    if (wait.kind === "tool" && wait.callId !== undefined && tools.has(wait.callId)) continue;
    if (status === "waiting_approval" || status === "running") waitingApproval += 1; else failed += 1;
  }
  return { total: finished + failed + running + waitingApproval, finished, failed, running, waitingApproval, timedOut };
}

interface Meter { input: number; output: number; total: number; reported: number; unknown: number; calls: number; pico: bigint; priced: number; refused: boolean }

function foldModelCalls(events: readonly JsonObject[]): Meter {
  const meter: Meter = { input: 0, output: 0, total: 0, reported: 0, unknown: 0, calls: 0, pico: 0n, priced: 0, refused: false };
  for (const event of events) {
    if (own(event, "kind") !== "studio.model.called") continue;
    const call = own(own(event, "metadata"), "modelCall");
    if (call === undefined) continue;
    meter.calls += 1;
    if (str(own(call, "refused")) !== undefined) meter.refused = true;
    const usage = own(call, "usage");
    if (typeof usage === "object" && usage !== null) {
      const input = count(own(usage, "inputTokens")), output = count(own(usage, "outputTokens")) + count(own(usage, "reasoningTokens"));
      const total = typeof own(usage, "totalTokens") === "number" ? count(own(usage, "totalTokens")) : input + output;
      // Output holds every token that is not input (the answer and its thinking), so input + output = total.
      const out = Math.max(output, total - input);
      meter.reported += 1; meter.input += input; meter.output += out; meter.total += input + out;
    } else meter.unknown += 1;
    const costUsd = own(call, "costUsd");
    const pico = typeof costUsd === "number" && Number.isFinite(costUsd) && costUsd >= 0 ? studioCostPico(costUsd) : NaN;
    if (Number.isFinite(pico)) { meter.pico += BigInt(pico); meter.priced += 1; }
  }
  return meter;
}

function codeOf(run: RunRecordRun, events: readonly JsonObject[], interrupts: readonly RunRecordInterrupt[], kind: string, meter: Meter): string {
  const failedApproval = run.steps?.some((step) => own(step, "kind") === "approval" && own(step, "status") === "failed") === true;
  const denied = interrupts.some((wait) => (wait.kind === "approval" || wait.kind === "tool") && wait.status === "resolved" && wait.resolution?.decision === "reject");
  if (kind === "policy" && (failedApproval || denied)) return "APPROVAL_DENIED";
  const spawnRefusal = events.filter((event) => own(event, "kind") === "studio.subagent" && own(own(event, "metadata"), "phase") === "refused").at(-1);
  const spawnCode = str(own(own(spawnRefusal, "metadata"), "code"));
  if (spawnCode !== undefined && /^[a-z][a-z0-9_]*$/.test(spawnCode)) return `TEAM_${spawnCode.toUpperCase()}`;
  if (kind === "policy" && meter.refused) return "MODEL_REFUSED";
  return kind === "setup" ? "RUN_SETUP_REFUSED" : "RUN_POLICY_REFUSED";
}

function refusalOf(run: RunRecordRun, events: readonly JsonObject[], facts: RunRecordFacts, meter: Meter): RefusalEnvelope | undefined {
  const given = facts.refusal;
  if (given !== undefined) {
    const known = ownEntry(RUN_RECORD_REFUSAL_CODES, given.code);
    return {
      kind: given.kind, code: given.code, cause: given.cause ?? known?.cause ?? "The run was refused.", next: given.next ?? known?.next ?? "Check the run's setup, then start it again.",
      ...(given.docs === undefined ? {} : { docs: given.docs }),
      ...(given.retryable ?? known?.retryable) === undefined ? {} : { retryable: (given.retryable ?? known?.retryable)! }
    };
  }
  if (run.status === "refused") return refusedRunEnvelope(run, events, facts, meter);
  // Core's terminal refusal: Studio publishes `metadata.refusal` on a failed run only from the runner's own field.
  if (run.status !== "failed") return undefined;
  const kind = own(own(run.metadata, "refusal"), "kind");
  if (kind !== "policy" && kind !== "setup") return undefined;
  const code = codeOf(run, events, facts.interrupts ?? [], kind, meter);
  const { kind: _known, ...words } = ownEntry(RUN_RECORD_REFUSAL_CODES, code)!;
  return { kind, code, ...words };
}

/**
 * A refused run's refusal: the runner's envelope Studio publishes on a refused view's `metadata.refusal`. A view without a
 * whole envelope (an older record) gets the code its steps and approvals give, under the kind it names (policy by default).
 */
function refusedRunEnvelope(run: RunRecordRun, events: readonly JsonObject[], facts: RunRecordFacts, meter: Meter): RefusalEnvelope {
  const published = own(run.metadata, "refusal");
  const kind = str(own(published, "kind"));
  const code = str(own(published, "code"));
  if (kind !== undefined && code !== undefined && /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/.test(code)) {
    const known = ownEntry(RUN_RECORD_REFUSAL_CODES, code);
    const docs = str(own(published, "docs"));
    const given = own(published, "retryable");
    const retryable = typeof given === "boolean" ? given : known?.retryable;
    return {
      kind, code, cause: str(own(published, "cause")) ?? known?.cause ?? "The run was refused.", next: str(own(published, "next")) ?? known?.next ?? "Check the run's setup, then start it again.",
      ...(docs === undefined ? {} : { docs }),
      ...(retryable === undefined ? {} : { retryable })
    };
  }
  const named = kind === "setup" ? "setup" : "policy";
  const fallback = codeOf(run, events, facts.interrupts ?? [], named, meter);
  const { kind: _known, ...words } = ownEntry(RUN_RECORD_REFUSAL_CODES, fallback)!;
  return { kind: named, code: fallback, ...words };
}

function controlOf(run: RunRecordRun, facts: RunRecordFacts, status: RunRecordStatus, refused: boolean): RunRecordControl | undefined {
  if (facts.control !== undefined) {
    const given = facts.control;
    return { action: given.action, actor: actorOf(given.actor, "system"), ...(given.reason === undefined ? {} : { reason: given.reason }), at: given.at };
  }
  // A cap or a refusal stopped it, not a person's Stop: no control action is made up for it.
  if (refused || status !== "stopped" || run.status !== "cancelled") return undefined;
  const at = str(run.endedAt) ?? str(run.updatedAt) ?? run.createdAt;
  const reason = str(run.policy?.cancellationReason);
  return reason === undefined ? { action: "cancel", actor: { kind: "user", display: "user" }, at }
    : { action: "cancel", actor: { kind: "system", display: "studio" }, reason, at };
}

function reasonOf(run: RunRecordRun, facts: RunRecordFacts, status: RunRecordStatus, steps: RunRecordSteps, control: RunRecordControl | undefined): string | undefined {
  if (status === "interrupted") return facts.interruption ?? "worker_exited";
  if (control !== undefined && (status === "stopped" || control.action === "pause")) {
    if (control.reason === "deployment_emergency_stop") return "deployment_emergency_stop";
    if (control.actor.kind === "operator") return "stopped_by_operator";
    if (control.actor.kind === "user") return "cancelled_by_user";
    const word = control.reason === undefined ? undefined : ownEntry(CANCELLATION_REASON, control.reason) ?? (RUN_RECORD_STATUS_REASONS as readonly string[]).find((item) => item === control.reason);
    if (word !== undefined) return word;
  }
  if (status === "failed" && steps.timedOut > 0) return "timed_out";
  if (run.stopReason?.kind === "step_limit") return "step_limit";
  return undefined;
}

function promotionDecisionIdOf(run: RunRecordRun, events: readonly JsonObject[], facts: RunRecordFacts): string | undefined {
  const explicit = str(facts.promotionDecisionId)?.trim();
  if (explicit !== undefined && explicit !== "") return explicit;
  const fromMetadata = str(own(run.metadata, "promotionDecisionId"))?.trim();
  if (fromMetadata !== undefined && fromMetadata !== "") return fromMetadata;
  let fromEvent: string | undefined;
  for (const event of events) {
    const kind = own(event, "kind");
    if (kind !== "studio.promotion.decided" && kind !== "promotion.decided") continue;
    const id = (str(own(event, "promotionDecisionId")) ?? str(own(own(event, "metadata"), "promotionDecisionId")))?.trim();
    if (id !== undefined && id !== "") fromEvent = id;
  }
  return fromEvent;
}

function sourceOf(run: RunRecordRun): RunRecordSource {
  const starter = run.startedBy?.kind;
  if (starter === "schedule") return "schedule";
  if (run.metadata !== undefined && Object.hasOwn(run.metadata, "channelInboxAdmission")) return "channel";
  if (starter === "person") return "studio";
  // A fork or a Run again is made from a Studio page or the API; the record has no stamp to tell them apart.
  return run.startedBy === undefined && run.lineage !== undefined ? "studio" : "api";
}

/**
 * The run record for one run, from the run (a Studio run view or the fields of one), its event log (log rows or bare
 * events, any order of rows), and what the host knows beside them. Pure: the same inputs give the same record.
 */
export function deriveRunRecord(run: RunRecordRun, events: readonly RunRecordEvent[], facts: RunRecordFacts = {}): RunRecordV1 {
  const ordered = eventsInOrder(events);
  const meter = foldModelCalls(ordered);
  const refusal = refusalOf(run, ordered, facts, meter);
  const shown = ownEntry(STATUS_OF, run.status) ?? "failed";
  const status: RunRecordStatus = refusal === undefined ? shown
    : shown === "refused" || refusal.kind === "policy" ? "refused" : refusal.kind === "limit" ? "stopped" : shown === "stopped" ? "stopped" : "failed";
  const steps = foldSteps(ordered, facts.interrupts ?? [], status);
  const control = controlOf(run, facts, status, refusal !== undefined);
  const statusReason = refusal?.code ?? reasonOf(run, facts, status, steps, control);
  const terminal = RUN_RECORD_TERMINAL_STATUSES.includes(status);
  const startedAt = status === "queued" ? undefined : str(run.startedAt);
  const endedAt = terminal ? str(run.endedAt) ?? str(run.updatedAt) : undefined;
  const span = startedAt !== undefined && endedAt !== undefined ? Date.parse(endedAt) - Date.parse(startedAt) : NaN;
  const firstInput = own(run.steps?.find((step) => own(step, "kind") === "input"), "input") ?? own(run.steps?.[0], "input");
  const asked = facts.title ?? textOf(firstInput);
  const title = asked !== undefined && oneLine(asked) !== "" ? oneLine(asked) : str(run.entryId) ?? run.workflowId;
  const modelCalled = ordered.find((event) => own(event, "kind") === "studio.model.called");
  const effective = str(run.model?.effective) ?? str(own(own(own(modelCalled, "metadata"), "modelCall"), "model"));
  const requested = str(run.model?.requested);
  const provider = effective !== undefined && effective.includes(":") ? effective.slice(0, effective.indexOf(":")) : undefined;
  const lineage = {
    ...(str(run.lineage?.parentRunId) === undefined ? {} : { parentRunId: run.lineage!.parentRunId! }),
    ...(str(run.policy?.rerunOf ?? undefined) !== undefined ? { retryOf: run.policy!.rerunOf! } : run.lineage?.relation === "replay" && str(run.lineage.parentRunId) !== undefined ? { retryOf: run.lineage.parentRunId! } : {}),
    ...((run.lineage?.relation === "fork" || run.lineage?.relation === "copy") && str(run.lineage.parentRunId) !== undefined ? { forkOf: run.lineage.parentRunId! } : {})
  };
  const waits = facts.interrupts ?? [];
  const decided = waits.filter((wait) => (wait.kind === "approval" || wait.kind === "tool") && wait.status === "resolved" && wait.resolution != null
    && (wait.resolution.decision === "approve" || wait.resolution.decision === "reject"))
    .sort((a, b) => Date.parse(a.resolution!.resolvedAt) - Date.parse(b.resolution!.resolvedAt)).at(-1);
  const askedApproval = waits.some((wait) => wait.kind === "approval" || wait.kind === "tool");
  const approvals: RunRecordApprovals | undefined = !askedApproval ? undefined : {
    waiting: steps.waitingApproval,
    ...(decided === undefined ? {} : { lastDecision: {
      decision: decided.resolution!.decision === "approve" ? "approved" : "denied",
      actor: decided.resolution!.actor === "studio-tests" ? { kind: "system", display: "studio-tests" } : actorOf({ kind: "user", display: decided.resolution!.actor }, "user"),
      at: decided.resolution!.resolvedAt
    } })
  };
  const allPriced = meter.calls > 0 && meter.priced === meter.calls;
  const cost: RunRecordCost | undefined = facts.cost !== undefined ? { scope: "run", ...facts.cost, currency: "USD" }
    : allPriced ? { scope: "run", basis: "live_meter", amount: usdOf(meter.pico), currency: "USD" } : undefined;
  const threadId = str(run.threadId);
  const promotionDecisionId = promotionDecisionIdOf(run, ordered, facts);
  return {
    schema: RUN_RECORD_SCHEMA,
    runId: run.id,
    kind: facts.kind ?? (threadId !== undefined ? "chat-turn" : "workflow"),
    source: facts.source ?? sourceOf(run),
    title,
    ...(facts.agent !== undefined ? { agent: facts.agent } : str(run.entryId) !== undefined ? { agent: { id: run.entryId!, name: run.entryId! } } : {}),
    ...(threadId === undefined ? {} : { threadId }),
    ...(facts.turnIndex === undefined ? {} : { turnIndex: facts.turnIndex }),
    ...(Object.keys(lineage).length === 0 ? {} : { lineage }),
    status,
    ...(statusReason === undefined ? {} : { statusReason }),
    times: {
      createdAt: run.createdAt, ...(startedAt === undefined ? {} : { startedAt }), ...(endedAt === undefined ? {} : { endedAt }),
      ...(Number.isFinite(span) && span >= 0 ? { durationMs: span } : {})
    },
    ...(effective === undefined && requested === undefined ? {} : { model: {
      ...(requested === undefined ? {} : { requested }), ...(effective === undefined ? {} : { effective }), ...(provider === undefined ? {} : { provider })
    } }),
    steps,
    ...(meter.reported === 0 ? {} : { tokens: { input: meter.input, output: meter.output, total: meter.total, ...(meter.unknown === 0 ? {} : { usageUnknownCalls: meter.unknown }) } }),
    ...(cost === undefined ? {} : { cost }),
    ...(facts.memory === undefined ? {} : { memory: facts.memory }),
    ...(facts.evidence === undefined ? {} : { evidence: facts.evidence }),
    ...(promotionDecisionId === undefined ? {} : { promotionDecisionId }),
    ...(refusal === undefined ? {} : { refusal }),
    ...(control === undefined ? {} : { control }),
    ...(approvals === undefined ? {} : { approvals })
  };
}

/**
 * A chat's totals from its run records: `runs` counts the thread's records (one per run id; another thread's records are
 * left out). Tokens and cost are present only when every run has its figure, so a chat's cost is not a partial sum; the
 * cost is `billed` only when every run's is.
 */
export function deriveThreadTotals(threadId: string, records: readonly RunRecordV1[]): ThreadTotalsV1 {
  const runs = new Map<string, RunRecordV1>();
  for (const record of records) if (record.threadId === threadId) runs.set(record.runId, record);
  const list = [...runs.values()];
  const tokens = list.length > 0 && list.every((record) => record.tokens !== undefined) ? { total: list.reduce((sum, record) => sum + record.tokens!.total, 0) } : undefined;
  const picos = list.map((record) => (record.cost === undefined ? undefined : picoOf(record.cost.amount)));
  const cost = list.length > 0 && picos.every((pico) => pico !== undefined) ? {
    scope: "thread" as const, basis: list.every((record) => record.cost!.basis === "billed") ? "billed" as const : "live_meter" as const,
    amount: usdOf(picos.reduce((sum: bigint, pico) => sum + pico!, 0n)), currency: "USD" as const
  } : undefined;
  return { schema: THREAD_TOTALS_SCHEMA, threadId, runs: list.length, ...(tokens === undefined ? {} : { tokens }), ...(cost === undefined ? {} : { cost }) };
}

const countSchema: StudioJsonSchema = { type: "integer", minimum: 0 };
const textSchema: StudioJsonSchema = { type: "string", minLength: 1 };
const amountSchema: StudioJsonSchema = { type: "string", pattern: "^\\d+(\\.\\d{1,12})?$", description: "Exact decimal USD." };
const refSchema = (name: string): StudioJsonSchema => ({ $ref: `#/components/schemas/${name}` });
const strictSchema = (properties: Record<string, StudioJsonSchema>, optional: readonly string[] = []): StudioJsonSchema =>
  ({ type: "object", additionalProperties: false, required: Object.keys(properties).filter((key) => !optional.includes(key)), properties });
const actorSchema = strictSchema({
  kind: { enum: [...RUN_RECORD_ACTOR_KINDS] },
  display: { type: "string", minLength: 1, maxLength: RUN_RECORD_ACTOR_DISPLAY_MAX, pattern: "^[^@/\\\\~][^@/\\\\]*$", description: "A short display name: not an email, a token or a path." }
});

/** JSON Schemas of the run record shapes, merged into the OpenAPI components. */
export const RUN_RECORD_COMPONENT_SCHEMAS: Readonly<Record<string, StudioJsonSchema>> = {
  RefusalEnvelope: {
    ...strictSchema({ kind: textSchema, code: { type: "string", pattern: "^[A-Z][A-Z0-9]*(_[A-Z0-9]+)*$" }, cause: textSchema, next: textSchema, docs: textSchema, retryable: { type: "boolean" } }, ["docs", "retryable"]),
    description: "A refusal: what said no (kind), its code, what happened (cause) and what to do next."
  },
  RunRecordV1: {
    ...strictSchema({
      schema: { const: RUN_RECORD_SCHEMA }, runId: textSchema, kind: textSchema, source: { enum: [...RUN_RECORD_SOURCES] }, title: { type: "string" },
      agent: strictSchema({ id: textSchema, name: { type: "string" } }), threadId: textSchema, turnIndex: { type: "integer", minimum: 1 },
      lineage: strictSchema({ parentRunId: textSchema, retryOf: textSchema, forkOf: textSchema, resumedFromCheckpoint: textSchema }, ["parentRunId", "retryOf", "forkOf", "resumedFromCheckpoint"]),
      status: { enum: [...RUN_RECORD_STATUSES] },
      statusReason: { anyOf: [{ enum: [...RUN_RECORD_STATUS_REASONS] }, { type: "string", pattern: "^[A-Z][A-Z0-9]*(_[A-Z0-9]+)*$" }], description: "A closed word, or the refusal's code when the record carries a refusal." },
      times: strictSchema({ createdAt: textSchema, startedAt: textSchema, endedAt: textSchema, durationMs: { type: "number", minimum: 0 } }, ["startedAt", "endedAt", "durationMs"]),
      model: strictSchema({ requested: textSchema, effective: textSchema, provider: textSchema }, ["requested", "effective", "provider"]),
      steps: strictSchema({ total: countSchema, finished: countSchema, failed: countSchema, running: countSchema, waitingApproval: countSchema, timedOut: countSchema }),
      tokens: strictSchema({ input: countSchema, output: countSchema, cacheRead: countSchema, cacheWrite: countSchema, total: countSchema, usageUnknownCalls: countSchema }, ["cacheRead", "cacheWrite", "usageUnknownCalls"]),
      cost: strictSchema({ scope: { const: "run" }, basis: { enum: ["live_meter", "billed"] }, amount: amountSchema, currency: { const: "USD" }, pricedAt: textSchema }, ["pricedAt"]),
      memory: strictSchema({ writes: countSchema, erases: countSchema }),
      evidence: strictSchema({ state: { enum: ["verified", "unverified", "abstained", "not_checked"] }, reason: { type: "string" } }, ["reason"]),
      promotionDecisionId: textSchema,
      refusal: refSchema("RefusalEnvelope"),
      control: strictSchema({ action: { enum: ["stop", "pause", "resume", "cancel"] }, actor: actorSchema, reason: textSchema, at: textSchema }, ["reason"]),
      approvals: strictSchema({ waiting: countSchema, lastDecision: strictSchema({ decision: { enum: ["approved", "denied"] }, actor: actorSchema, at: textSchema }) }, ["lastDecision"])
    }, ["agent", "threadId", "turnIndex", "lineage", "statusReason", "model", "tokens", "cost", "memory", "evidence", "promotionDecisionId", "refusal", "control", "approvals"]),
    description: "One run as every surface shows it (omega.run-record/v1): steps are agent actions (tool and sub-agent calls); a cost that is absent is unknown."
  },
  ThreadTotalsV1: {
    ...strictSchema({
      schema: { const: THREAD_TOTALS_SCHEMA }, threadId: textSchema, runs: countSchema, tokens: strictSchema({ total: countSchema }),
      cost: strictSchema({ scope: { const: "thread" }, basis: { enum: ["live_meter", "billed"] }, amount: amountSchema, currency: { const: "USD" } })
    }, ["tokens", "cost"]),
    description: "A chat's numbers (omega.thread-totals/v1): its run records added up; a figure is present only when every run has it."
  }
};
