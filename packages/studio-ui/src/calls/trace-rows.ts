// A turn's trace tree (STUDIO-10X §6.14, the owner's "I can't see traces") as rows: one concern, pure. The server's tree
// (`GET /runs/{id}/trace-tree`) becomes a waterfall on one time axis, the way a LangSmith run tree reads: the whole turn
// first, then each step and each wait for a person in the order they began, named as the story names them (the map's
// label, never a node id), with the model and tool calls made inside a step indented under it. A bar starts at the
// row's real offset from the turn's start, so steps that ran side by side start at the same x (P22). A person's wait is
// hatched and never counted as agent time. Every number is the server's (calm rule 16): the header line is the run
// totals', a step's tokens and cost its totals row's, a call's its own; nothing is summed or guessed here. A cost is
// said where a price exists and "not priced" where none does, with why. Nothing here says a run id or a file path. A
// call made inside a child workflow sits under the step that ran the child (§6.4: child workflows nest one level) and
// belongs to that step's node on the map; it keeps its own node in the child's graph, which is how it is told apart.
// The question a Stop withdrew while its step waited reads as what happened ("Withdrawn when you stopped"), on its row
// and in its details, as the story's row of that step says it, by the story's rule: the step stopped under it, and it
// was withdrawn while the step's latest attempt ran (every such question, when one Stop withdrew two). A step is told
// as the story tells it, on its row and in its details alike (stepStatus): the step a Stop ended while it waited for you
// is Cancelled, never "Waiting for you · no end recorded"; and one approval is one run, as the story and the map count
// it: the record that asked ("Asked you", with the step's own time before it asked; the person's time is the hatched
// wait row's) and the record of the run the decision resumed share one name, never "Policy approval #2", while a loop's
// second pass that asks again is #2.

import type {
  StudioAskOutcomeStatus, StudioCostTotals, StudioTokenTotals, StudioTraceModelCall, StudioTraceNode, StudioTraceNodeStatus, StudioTraceStep, StudioTraceToolCall,
  StudioTraceTree, StudioTraceWait
} from "@omega/studio-protocol/client";
import { modelWord } from "../graph/node-words.js";
import { toolCallText } from "../story/call-meta.js";
import { plural, seconds, usd } from "../story/run-line.js";
import { DECISION_WORD, decisionWords, recordedStatus } from "../story/step-rows.js";
import { askOutcomeWords, isAskProblem } from "./ask-words.js";
import { approvalWords, noPriceSet, noPriceSetWords, TOOL_STATUS_WORDS, UNKNOWN_USAGE_COST } from "./call-words.js";

export type TraceRowKind = "run" | StudioTraceNode["kind"];

export interface TraceRow {
  /** Stable within the turn: `turn` for the whole turn, else the node's id. */
  readonly id: string;
  readonly kind: TraceRowKind;
  /** The node, absent on the whole turn's row. */
  readonly node: StudioTraceNode | undefined;
  /** 0 for the whole turn, its steps and waits; 1 for a step's call; 2 for a model call inside an agent tool. */
  readonly depth: 0 | 1 | 2;
  /** The graph node it belongs to on this turn's map, for linked selection (a child workflow's call: its step's); null on the whole turn. */
  readonly nodeId: string | null;
  /** What `data-name` says: the node id of a step, a model id, a tool name, the turn's id (attributes only, never text). */
  readonly name: string;
  readonly status: StudioTraceNodeStatus | string;
  /** "Whole turn", "Draft reply", "Model call 2 · gemini-3.5-flash", `lookup_order(order_id: "A-1001")`, "Approved by you". */
  readonly label: string;
  /** The label in full (a tool call's arguments are shortened in the label; its title and its details hold them whole, rule 15). */
  readonly title: string;
  /** "Done · 1.1 s · 210 tokens · $0.0007". */
  readonly meta: string;
  /** Where its bar starts and how wide it is, in percent of the turn's time axis. */
  readonly left: number;
  readonly width: number;
  /** A person's time (a wait): drawn hatched, never agent time. */
  readonly hatched: boolean;
  /** An ask_agent or ask_agent_result call's own outcome (the server's `call.ask`): how the ask went; absent on any other row. */
  readonly ask?: StudioAskOutcomeStatus;
}

export interface TraceTreeRows {
  readonly rows: readonly TraceRow[];
  /** "4.3 s wall-clock · agent 2.2 s · waiting for you 2.1 s · 3 model calls · 1 tool call · 1,234 tokens · $0.0012". */
  readonly summary: string;
  /** A hatched bar is on screen (its note shows only then, §6.14). */
  readonly hasWaits: boolean;
}

/**
 * Who made each decision of a turn, by interrupt id: its record's actor (`resolution.actor`), read from the run's
 * interrupts, since a trace tree's wait carries no actor. A wait whose actor is not known says its decision alone.
 */
export type DecisionActors = ReadonlyMap<string, string>;

/** The interrupt a wait node stands for: its id is `wait:<interrupt id>` (the server's trace-tree.ts). */
const interruptOf = (wait: Pick<StudioTraceWait, "id">) => (wait.id.startsWith("wait:") ? wait.id.slice("wait:".length) : wait.id);

/** Who made a wait's decision, when `actors` knows. */
export const waitActor = (wait: Pick<StudioTraceWait, "id">, actors: DecisionActors | undefined) => actors?.get(interruptOf(wait));

/** How long a node took: its duration, "still open" while it runs or waits, or that no end was recorded. */
export function tookWords(node: Pick<StudioTraceNode, "status" | "durationMs" | "endedAt">, live: boolean): string {
  if (node.endedAt !== null && node.durationMs !== null) return seconds(node.durationMs);
  if (node.status === "running" || node.status === "waiting") return live ? "still open" : "no end recorded";
  if (node.status === "not-run") return "";
  return node.durationMs === null ? "no end recorded" : seconds(node.durationMs);
}

/** Tokens in words: "210 tokens", or "no token counts reported" when a call was made and none reported; undefined with no call. */
export function traceTokenWords(tokens: StudioTokenTotals, calls: number): string | undefined {
  if (calls === 0) return undefined;
  if (tokens.reportedCalls === 0) return "no token counts reported";
  return plural(tokens.total, "token");
}

/**
 * Cost in words, where a price exists: all priced "$0.0007"; some "cost: 2 of 3 calls priced ($0.0004)"; none "not
 * priced". Undefined with no model call.
 */
export function traceCostWords(cost: StudioCostTotals, calls: number, reportedCalls?: number): string | undefined {
  if (calls === 0) return undefined;
  if (reportedCalls === 0) return UNKNOWN_USAGE_COST;
  if (cost.usd === null || cost.pricedCalls === 0) return noPriceSetWords(cost.unpriced) ?? "not priced";
  if (cost.pricedCalls >= calls) return usd(cost.usd);
  return `cost: ${cost.pricedCalls} of ${plural(calls, "call")} priced (${usd(cost.usd)})`;
}

/** Why some calls carry no cost, in words ("No price set for openrouter:google/gemini-3.5-flash"). */
export function unpricedWhy(cost: StudioCostTotals): string | undefined {
  if (cost.unpriced.length === 0) return undefined;
  return cost.unpriced.map((item) => item.reason === "no-usage"
    ? `${item.model} reported no token counts for ${plural(item.calls, "call")}`
    : `${noPriceSet(item.model)}${item.pricedNow ? " when it was called (it has one now)" : ""}`).join(". ");
}

/**
 * The words of a step's, call's or wait's status (the header's words, run/status.ts). A decided wait says its decision
 * and who made it as Chat and the story's wait row do (story/step-rows.ts decisionWords), with `actor` its record's.
 */
export function statusWords(node: StudioTraceNode, actor?: string | undefined): string {
  if (node.kind === "wait") {
    if (node.status === "waiting") return "Waiting for you";
    if (node.withdrawn) return "Withdrawn";
    return node.decision === null ? "Waited for you" : Object.hasOwn(DECISION_WORD, node.decision) ? decisionWords(node.decision, actor) : "Decided";
  }
  return TOOL_STATUS_WORDS[node.status];
}

const join = (parts: ReadonlyArray<string | undefined | null | false>) => parts.filter((part): part is string => typeof part === "string" && part !== "").join(" · ");

const STOPPED_WORDS = "Withdrawn when you stopped";

const time = (iso: string | null) => (iso === null ? Number.NaN : Date.parse(iso));

/**
 * A step's status as the story tells it (step-rows.ts), on its Timing row and in its details alike. A record that waited
 * for a person, once its step ran again, is the first part of the run the decision resumed (`waited`, said "Asked
 * you"). The latest record of a step that still waited when the turn ended waits for no one, by the story's own rule
 * (recordedStatus): Cancelled when you stopped the turn (or it failed around it), Interrupted when omega dev stopped
 * under it. Any other status is the server's.
 */
export function stepStatus(step: StudioTraceStep, tree: StudioTraceTree): StudioTraceNodeStatus {
  if (step.status !== "waiting") return step.status;
  if (tree.nodes.some((node) => node.kind === "step" && node.nodeId === step.nodeId && node.occurrence > step.occurrence)) return "waited";
  const told = recordedStatus("waiting", undefined, tree.status);
  return told === "cancelled" || told === "interrupted" ? told : "waiting";
}

/**
 * A step status in words. The record that asked and was then resumed says what the step did, "Asked you", beside its
 * own time before it asked: "Waited for you" is a wait row's word, whose time is the person's.
 */
const stepStatusWords = (status: StudioTraceNodeStatus) => (status === "waited" ? "Asked you" : TOOL_STATUS_WORDS[status]);

/**
 * A step's status in words, on its Timing row and in its details alike ("Cancelled" for the step a Stop ended while it
 * waited, "Asked you" for the record that asked before the run its decision resumed).
 */
export function stepWords(step: StudioTraceStep, tree: StudioTraceTree): string {
  return stepStatusWords(stepStatus(step, tree));
}

/**
 * The waits a Stop withdrew (a cancelled turn): of each step whose latest run the story shows Cancelled (stepStatus),
 * every wait withdrawn while that run ran that is not a pause point, so two questions one Stop withdrew under one step
 * both say it. One withdrawn earlier and then asked again, or withdrawn by an earlier stop before Continue ran the step
 * again, keeps its own word.
 */
function stoppedWaits(tree: StudioTraceTree): ReadonlySet<string> {
  if (tree.status !== "cancelled") return new Set();
  const steps = new Map<string, StudioTraceStep>();
  for (const node of tree.nodes) if (node.kind === "step") steps.set(node.nodeId, node);
  return new Set(tree.nodes.filter((node): node is StudioTraceWait => {
    if (node.kind !== "wait" || !node.withdrawn || node.waitKind === "breakpoint") return false;
    const step = steps.get(node.nodeId);
    if (step === undefined || stepStatus(step, tree) !== "cancelled") return false;
    const began = time(step.startedAt);
    return !(Number.isFinite(began) && time(node.endedAt ?? node.startedAt) < began);
  }).map((wait) => wait.id));
}

/** A wait's words, on its Timing row and in its details alike: the question a Stop withdrew says "Withdrawn when you stopped". */
export function waitWords(wait: StudioTraceWait, tree: StudioTraceTree, actors?: DecisionActors | undefined): string {
  return stoppedWaits(tree).has(wait.id) ? STOPPED_WORDS : statusWords(wait, waitActor(wait, actors));
}

/**
 * Each step record's run of its node, as the story and the map count runs (step-rows.ts, map-overlay.ts): a record that
 * waited for a person, once its step ran again, belongs to the run its decision resumed, so one approval is one run.
 */
function stepRuns(tree: StudioTraceTree): ReadonlyMap<string, number> {
  const runs = new Map<string, number>();
  const counted = new Map<string, number>();
  for (const node of tree.nodes) {
    if (node.kind !== "step") continue;
    const before = counted.get(node.nodeId) ?? 0;
    runs.set(node.id, before + 1);
    if (stepStatus(node, tree) !== "waited") counted.set(node.nodeId, before + 1);
  }
  return runs;
}

/** The rows of `tree`; `title` names a step by its node, as the story and the map do; `actors` who made each decision. */
export function traceTreeRows(tree: StudioTraceTree, title: (nodeId: string) => string, actors?: DecisionActors | undefined): TraceTreeRows {
  const axis = Math.max(1, tree.wallMs, ...tree.nodes.map((node) => (node.offsetMs ?? 0) + (node.durationMs ?? 0)));
  const bar = (node: Pick<StudioTraceNode, "offsetMs" | "durationMs">) => ({
    left: node.offsetMs === null ? 0 : Math.min(100, (node.offsetMs / axis) * 100),
    width: node.offsetMs === null ? 0.5 : Math.max(0.5, ((node.durationMs ?? 0) / axis) * 100)
  });
  const turnStatus = TOOL_STATUS_WORDS[tree.status as StudioTraceNodeStatus] ?? tree.status;
  // An interrupted turn never ended: omega dev stopped under it, so it has no end to time to (the header's words).
  const turnTook = tree.status === "interrupted" ? "no end recorded" : tree.endedAt !== null ? seconds(tree.wallMs) : tree.live ? "still open" : "no end recorded";
  const rows: TraceRow[] = [{
    id: "turn", kind: "run", node: undefined, depth: 0, nodeId: null, name: tree.runId, status: tree.status, label: "Whole turn", title: "Whole turn",
    meta: join([turnStatus, turnTook]), left: 0, width: 100, hatched: false
  }];
  const modelIndex = new Map<string, number>();
  const byId = new Map(tree.nodes.map((node) => [node.id, node]));
  const stopped = stoppedWaits(tree);
  const runs = stepRuns(tree);
  for (const node of tree.nodes) {
    const shape = bar(node);
    const took = tookWords(node, tree.live);
    const parent = node.parentId === null ? undefined : byId.get(node.parentId);
    const step = parent?.kind === "tool" && parent.parentId !== null ? byId.get(parent.parentId) : parent;
    const mapNode = step?.kind === "step" ? step.nodeId : node.nodeId;
    const depth = node.parentId === null ? 0 : parent?.kind === "tool" && parent.parentId !== null ? 2 : 1;
    const base = { id: node.id, node, nodeId: mapNode, status: node.status, ...shape };
    if (node.kind === "step") {
      // As the story tells it: its status (and so its bar's colour), and how long it took by that status.
      const status = stepStatus(node, tree);
      const label = stepLabel(node, title, runs.get(node.id) ?? node.occurrence);
      rows.push({
        ...base, status, kind: "step", depth: 0, name: node.nodeId, label, title: label, hatched: false,
        meta: join([stepStatusWords(status), tookWords({ ...node, status }, tree.live), traceTokenWords(node.tokens, node.modelCalls),
          traceCostWords(node.cost, node.modelCalls, node.tokens.reportedCalls)])
      });
    } else if (node.kind === "model") {
      const index = (modelIndex.get(node.parentId ?? "") ?? 0) + 1;
      modelIndex.set(node.parentId ?? "", index);
      const label = `Model call ${index} · ${modelWord(node.call.model)}`;
      rows.push({
        ...base, kind: "model", depth, name: node.call.model, label, title: label, hatched: false, meta: join([statusWords(node), took, traceTokenWords(node.tokens, 1), traceCostWords(node.cost, 1, node.tokens.reportedCalls)])
      });
    } else if (node.kind === "tool") {
      // A call still waiting for a person has not started: no bar, and once the turn is over it never ran.
      const unstarted = node.call.status === "waiting" && node.startedAt === null;
      const ask = node.call.ask, collection = node.collection;
      if (node.call.toolName === "ask_agent_result" && (node.status === "running" || (ask?.status === "done" && collection !== undefined))) {
        const target = collection === undefined ? "unknown ask" : `${collection.agentName ?? "unknown agent"} (${collection.callId})`;
        const label = `ask_agent_result ${node.call.callId} -> ${target}`;
        const after = collection?.afterMs;
        const meta = node.status === "running" ? "waiting for answer" : `answered ${collection!.callId}${after === undefined ? "" : `, ${seconds(after)} after the ask`}`;
        rows.push({ ...base, kind: "tool", depth, name: node.call.toolName, label, title: label, hatched: false, meta });
        continue;
      }
      // An ask says how the ask went, with its time: the tool call's own "Done" says nothing of it.
      const label = toolLabel(node);
      rows.push({
        ...base, kind: "tool", depth, name: node.call.toolName, label: label.short, title: label.full,
        hatched: false, ...(ask === undefined ? unstarted ? { width: 0 } : {} : { ask: ask.collectedBy?.status ?? ask.status }),
        meta: join([ask === undefined ? statusWords(node) : askOutcomeWords(ask, null, node.call.toolName),
          ask === undefined && unstarted && node.status !== "waiting" ? "not run" : took, ...(ask === undefined ? [node.call.tag] : []),
          node.call.approval === undefined ? undefined : approvalWords(node.call.approval)])
      });
    } else {
      const word = stopped.has(node.id) ? STOPPED_WORDS : statusWords(node, waitActor(node, actors));
      rows.push({
        ...base, kind: "wait", depth: 0, name: node.label ?? node.waitKind, label: word, title: word, hatched: true,
        meta: join([waitAbout(node, title), took])
      });
    }
  }
  const summary = join([
    tree.endedAt === null && tree.live ? `${seconds(tree.wallMs)} so far` : `${seconds(tree.wallMs)} wall-clock`,
    `agent ${seconds(tree.agentMs)}`,
    tree.humanWaitMs > 0 ? `waiting for you ${seconds(tree.humanWaitMs)}` : undefined,
    tree.modelCalls === 0 ? undefined : plural(tree.modelCalls, "model call"),
    toolCallWords(tree),
    traceTokenWords(tree.tokens, tree.modelCalls),
    traceCostWords(tree.cost, tree.modelCalls, tree.tokens.reportedCalls)
  ]);
  return { rows, summary, hasWaits: tree.nodes.some((node) => node.kind === "wait") };
}

/**
 * The turn's tool calls as the server counted them, saying which did not run (a call answered with an
 * instruction, or one the turn stopped under before it ran): "1 tool call (not run)", "3 tool calls (1 not run)".
 */
function toolCallWords(tree: StudioTraceTree): string | undefined {
  if (tree.toolCalls === 0) return undefined;
  const notRun = Math.min(tree.toolCalls, tree.nodes.filter((node) => node.kind === "tool" && node.status === "not-run").length);
  const calls = plural(tree.toolCalls, "tool call");
  return notRun === 0 ? calls : notRun === tree.toolCalls ? `${calls} (not run)` : `${calls} (${notRun} not run)`;
}

const PROBLEM_STATUSES: ReadonlySet<string> = new Set(["error", "failed", "cancelled"]);

/** Whether a row is a problem: its status is error, failed or cancelled, or it is an ask that got no answer (ask-words.ts). */
export const isProblemRow = (row: Pick<TraceRow, "status" | "ask">): boolean =>
  PROBLEM_STATUSES.has(row.status) || (row.ask !== undefined && isAskProblem(row.ask));

export interface TraceFilter {
  /** Matched, case-insensitively, against a row's label, title and name; blank matches every row. */
  readonly text: string;
  /** Keep only the rows that failed, errored or were cancelled. */
  readonly problemsOnly: boolean;
}

/**
 * The rows that pass `filter`: a row that matches, the step a matching call was made in (so the call stays indented under
 * it), and always the whole turn's row. Pure: a kept row is the same row, so its bar keeps its left and width on the
 * turn's time axis. With no filter every row is kept.
 */
export function filterTraceRows(rows: readonly TraceRow[], filter: TraceFilter): readonly TraceRow[] {
  const needle = filter.text.trim().toLowerCase();
  if (needle === "" && !filter.problemsOnly) return rows;
  const matches = (row: TraceRow) => (!filter.problemsOnly || isProblemRow(row))
    && (needle === "" || [row.label, row.title, row.name].some((words) => words.toLowerCase().includes(needle)));
  const keep = new Set<string>();
  const byId = new Map(rows.map((row) => [row.id, row]));
  let step: TraceRow | undefined;
  for (const row of rows) {
    if (row.kind === "run") { keep.add(row.id); continue; }
    if (row.depth === 0) step = row;
    if (!matches(row)) continue;
    let item: TraceRow | undefined = row;
    while (item !== undefined && !keep.has(item.id)) {
      keep.add(item.id);
      if (item.depth === 0) break;
      const parentId: string | null | undefined = item.node?.parentId;
      item = (parentId == null ? undefined : byId.get(parentId)) ?? step;
    }
  }
  return rows.filter((row) => keep.has(row.id));
}

/** A step's name; a second run of the same step says which ("Classify #2"; stepRuns). */
function stepLabel(step: StudioTraceStep, title: (nodeId: string) => string, run: number): string {
  return run > 1 ? `${title(step.nodeId)} #${run}` : title(step.nodeId);
}

function toolLabel(node: StudioTraceToolCall): { readonly short: string; readonly full: string } {
  return node.call.arguments === null ? { short: node.call.toolName, full: node.call.toolName } : toolCallText(node.call);
}

/** What a wait was about: the tool or question, and the step it was in. */
function waitAbout(node: StudioTraceWait, title: (nodeId: string) => string): string {
  const step = title(node.nodeId);
  return node.label === null || node.label === "" ? step : `${node.label} in ${step}`;
}

/**
 * Whether a call was made inside a child workflow: the run that made it was a child's (`childRunId`, protocol
 * trace-tree.ts), never read off its node, whose id may be the same as the step of the turn that ran the child. Try this
 * call tries the calls of the turn's own steps only (the server refuses a child's).
 */
export function isChildCall(node: Pick<StudioTraceModelCall | StudioTraceToolCall, "childRunId">): boolean {
  return node.childRunId !== undefined;
}

/** The model calls of one step, in the order they began (the step view's "LLM calls (N)" and Try this call read them). */
export function modelCallsOf(tree: StudioTraceTree, stepId: string): readonly StudioTraceModelCall[] {
  return tree.nodes.filter((node): node is StudioTraceModelCall => node.kind === "model" && node.parentId === stepId);
}

/** "+1.2 s" from the turn's start, or undefined when the start is unknown. */
export function offsetWords(node: Pick<StudioTraceNode, "offsetMs">): string | undefined {
  return node.offsetMs === null ? undefined : `+${seconds(node.offsetMs)}`;
}
