// `/studio/v1` calls: one node's Calls list (`GET /runs/{runId}/calls?nodeId=`), a run's local trace
// (`GET /runs/{runId}/trace`) and its trace tree (`GET /runs/{runId}/trace-tree`, read with the run totals: trace-tree.ts). They read what Studio recorded for the run: its event log and its trace file, and the
// run's tool calls waiting for a person (their pending interrupts, as clients see them). The trace is settled against
// the run's status as its header shows it: the run index's, and those waits (trace-liveness.ts).

import type { AgentWorkflowStreamEvent, JsonObject } from "@omega/core";
import { StudioProtocolError, type StudioContentLane, type StudioNodeCalls, type StudioRunTrace, type StudioSubagent, type StudioTraceNode, type StudioTraceTree } from "@omega/studio-protocol";
import type { StudioInterruptRow } from "../interrupts/interrupt-store.js";
import type { StudioSessionKeys } from "../keys/session-keys.js";
import type { StudioPriceBook } from "../prices/price-book.js";
import type { StudioRoute, StudioRouteContext } from "../routes/route.js";
import { keptAskedRunIds, readAskedRun, withAgentRunHint } from "../runs/read-asked-run.js";
import { traceEventOf } from "./local-trace.js";
import { runIdOf } from "../routes/runs.js";
import { pendingAskedRuns, projectRunAsks } from "../threads/run-ask-inspection.js";
import { readRunView } from "../threads/run-views.js";
import { createLaneRedaction } from "../stream/modes/lane-redaction.js";
import type { StudioLocalTrace } from "./local-trace.js";
import { foldNodeCalls, type WaitingToolCall } from "./node-calls.js";
import { readAskCollections, readEarlierAskSends } from "./read-ask-collections.js";
import { projectStudioCostLabels, readStudioRunTotals, studioWaitEnd, studioWaitStart } from "../summary/routes.js";
import { readRunToolWaits } from "./tool-waits.js";
import { studioTraceTree, type StudioTraceWaitInput } from "./trace-tree.js";
import type { TraceToolWait } from "./trace-liveness.js";
import { traceSpans } from "./trace-spans.js";
import { reviewerNotesForRun, type StudioReviewerNotes } from "../content-lane/reviewer-notes.js";

/**
 * What the calls routes read beside the run store: this server's content lane, the runs' local traces, the price
 * table calls are priced with (prices/price-book.ts) and the model keys given this session (keys/session-keys.ts).
 */
export interface StudioCallsState {
  readonly contentLane: StudioContentLane;
  readonly trace: StudioLocalTrace;
  readonly prices: StudioPriceBook;
  readonly keys: StudioSessionKeys;
}

async function nodeCalls(context: StudioRouteContext): Promise<void> {
  const { state, url } = context;
  const runId = runIdOf(context);
  const nodeIds = url.searchParams.getAll("nodeId");
  const nodeId = nodeIds[0] ?? "";
  if (nodeIds.length !== 1 || nodeId === "" || [...url.searchParams.keys()].some((key) => key !== "nodeId")) {
    throw new StudioProtocolError("invalid_request", "calls take one nodeId: /studio/v1/runs/{runId}/calls?nodeId=<node>", 400, { field: "nodeId" });
  }
  const asked = await readAskedRun(state, runId);
  const view = asked?.view ?? await readRunView(state, runId);
  const lane = state.calls.contentLane;
  const waiting: WaitingToolCall[] = (await toolWaits(context, runId)).filter((row) => row.nodeId === nodeId).map((row) => ({
    ...toolWaitOf(row), arguments: lane === "local" && isObject(row.input) ? row.input : null
  }));
  // A fresh served lane holds incomplete values across deltas; the durable execution log stays raw.
  const redactLane = createLaneRedaction(state.secrets);
  const logged = asked?.events ?? await state.devStore.runStore.events.list(runId);
  const askHistory = await readAskCollections(state, view, logged);
  const events = logged.map((item) => ({
    ...item, event: redactLane(item.event as unknown as AgentWorkflowStreamEvent) as unknown as JsonObject
  }));
  const children = await state.devStore.askedRuns?.children(runId) ?? [];
  const pending = pendingAskedRuns(view, logged, children, state.reads.registry.active.get(runId)?.snapshot.executionId);
  const folded = foldNodeCalls(events, nodeId, waiting, askHistory, keptAskedRunIds(logged, children), pending, lane === "local");
  const notes = await reviewerNotesForRun(state, runId);
  const body: StudioNodeCalls = { runId, nodeId, contentLane: lane, ...folded };
  context.reply.json(200, notes?.redact(body) ?? body);
}

async function runTrace(context: StudioRouteContext): Promise<void> {
  const runId = runIdOf(context);
  if (context.url.search !== "") throw new StudioProtocolError("invalid_request", "the trace takes no parameters", 400);
  const asked = await readAskedRun(context.state, runId);
  const run = asked?.view ?? await withAgentRunHint(context.state, runId, () => readRunView(context.state, runId));
  const waits: TraceToolWait[] = (await toolWaits(context, runId)).map((row) => ({ ...toolWaitOf(row), nodeId: row.nodeId }));
  // Every event recorded before the status and the waits were read is in the file before it is read: the spans
  // cannot lag them (a call decided since then has begun, and traceSpans drops its wait).
  const { state } = context;
  const events = asked === undefined
    ? await state.calls.trace.written().then(() => state.calls.trace.read(runId))
    : asked.events.flatMap(({ event }) => traceEventOf(runId, event) ?? []);
  const children = await state.devStore.askedRuns?.children(runId) ?? [];
  const askedRuns = children.length === 0 ? undefined : (await readTraceTree(state, runId, children)).askedRuns;
  const body: StudioRunTrace = { runId, traceId: run.traceId, events: events.length, spans: traceSpans(runId, events, run.status, waits),
    ...(run.askedBy === undefined ? {} : { askedBy: run.askedBy }), ...(askedRuns === undefined ? {} : { askedRuns }) };
  const notes = await reviewerNotesForRun(state, runId);
  context.reply.json(200, notes?.redact(body) ?? body);
}

async function runTraceTree(context: StudioRouteContext): Promise<void> {
  const runId = runIdOf(context);
  if (context.url.search !== "") throw new StudioProtocolError("invalid_request", "the trace tree takes no parameters", 400);
  context.reply.json(200, await studioRunTraceTree(context.state, runId));
}

/** The trace-tree answer for a run: what `GET /runs/{runId}/trace-tree` sends, and what a share freezes. */
export async function studioRunTraceTree(state: StudioRouteContext["state"], runId: string) {
  const children = await state.devStore.askedRuns?.children(runId) ?? [];
  return withAgentRunHint(state, runId, () => readTraceTree(state, runId, children));
}

async function readTraceTree(state: StudioRouteContext["state"], runId: string, children: Parameters<typeof keptAskedRunIds>[1]) {
  const read = await readStudioRunTotals(state, runId);
  const waits: StudioTraceWaitInput[] = read.waits.map((row) => ({
    id: row.id, kind: row.kind, nodeId: row.nodeId, label: row.kind === "tool" ? row.tool?.toolName ?? row.label : waitLabel(row),
    since: studioWaitStart(row), until: studioWaitEnd(row), decision: row.resolution?.decision ?? null, withdrawn: row.status === "withdrawn",
    ...(row.kind === "tool" ? {
      tool: {
        callId: row.key, toolName: row.tool?.toolName ?? row.label ?? "tool", tag: row.tool?.tag ?? null,
        arguments: state.calls.contentLane === "local" && isObject(row.input) ? row.input : null
      }
    } : {})
  }));
  const activeExecutionId = state.reads.registry.active.get(runId)?.snapshot.executionId;
  const [askHistory, view, earlierSends] = await Promise.all([
    readAskCollections(state, read.view, read.events),
    // The tree serves step records but not checkpoints. Apply the same scoped projection as run detail.
    projectRunAsks(state, { ...read.view, checkpoints: [] }, read.events.map(({ event }) => event),
      activeExecutionId, children),
    readEarlierAskSends(state, read.view, read.events)
  ]);
  const body = studioTraceTree({
    runId, contentLane: state.calls.contentLane, events: read.events, steps: view.steps, waits, totals: read.totals, now: read.now,
    askedRunIds: keptAskedRunIds(read.events, children),
    pendingAsks: pendingAskedRuns(read.view, read.events, children, activeExecutionId),
    ...(read.view.askedBy === undefined ? {} : { askedBy: read.view.askedBy }),
    pricedNow: (model) => state.calls.prices.priceOf(model) !== undefined,
    lateSubagents: state.reads.registry.lateSubagentEvents(runId),
    ...(askHistory === undefined ? {} : { askHistory }),
    ...(earlierSends === undefined ? {} : { earlierSends })
  });
  const notes = await reviewerNotesForRun(state, runId);
  return notes === undefined ? body : projectStudioTraceTree(body, notes);
}

/** Project display text without changing the completed tree's structure or timing. */
function projectStudioTraceTree(tree: StudioTraceTree, notes: StudioReviewerNotes): StudioTraceTree {
  const subagent = (row: StudioSubagent): StudioSubagent => ({
    ...row, task: notes.redact(row.task), message: notes.redact(row.message), outputPreview: notes.redact(row.outputPreview),
    children: row.children.map(subagent)
  });
  return {
    ...tree, cost: projectStudioCostLabels(tree.cost, notes),
    ...(tree.subagents === undefined ? {} : { subagents: tree.subagents.map(subagent) }),
    nodes: tree.nodes.map((node): StudioTraceNode => {
      switch (node.kind) {
        case "step": return {
          ...node, input: notes.redactContent(node.input), output: notes.redactContent(node.output), error: notes.redact(node.error),
          cost: projectStudioCostLabels(node.cost, notes)
        };
        case "wait": return { ...node, label: notes.redact(node.label) };
        case "tool": {
          const { call } = node;
          return { ...node, call: {
            ...call, arguments: notes.redactContent(call.arguments), progress: notes.redactContent(call.progress), error: notes.redact(call.error),
            ...(call.result === undefined ? {} : { result: notes.redactContent(call.result) }),
            ...(call.approval === undefined ? {} : { approval: { ...call.approval, reason: notes.redact(call.approval.reason) } })
          } };
        }
        case "model": {
          const { call } = node;
          const content = call.content === null ? null : {
            ...call.content, prompt: call.content.prompt.map((message) => ({ ...message, content: notes.redact(message.content) })),
            response: notes.redact(call.content.response),
            ...(call.content.reasoningSummary === undefined ? {} : { reasoningSummary: notes.redact(call.content.reasoningSummary) })
          };
          return { ...node, cost: projectStudioCostLabels(node.cost, notes), call: {
            ...call, model: notes.redact(call.model), content, ...(call.refused === undefined ? {} : { refused: notes.redact(call.refused) })
          } };
        }
      }
    })
  };
}

/**
 * What a wait asked about. A wait lifted from an embedded child is listed on its parent step, so it reads
 * "<parent step> · <child step>" (the child's label, else the last segment of its namespaced id), as the turn's
 * other-waits line names it: two lifted waits of one step stay apart. Every other wait keeps its own label.
 */
function waitLabel(row: StudioInterruptRow): string | null {
  const childNodeId = Object.hasOwn(row, "childNodeId") ? row.childNodeId : undefined;
  if (typeof childNodeId !== "string" || childNodeId === "") return row.label;
  const childLabel = Object.hasOwn(row, "childLabel") ? row.childLabel : undefined;
  const child = typeof childLabel === "string" && childLabel !== "" ? childLabel : childNodeId.split(":").at(-1) ?? childNodeId;
  const parent = row.label ?? row.nodeId;
  return child.trim().toLowerCase() === parent.trim().toLowerCase() ? parent : `${parent} · ${child}`;
}

/** The run's tool calls waiting for a person, as clients see them (tool-waits.ts): the rows the header reads. */
async function toolWaits({ state }: StudioRouteContext, runId: string): Promise<StudioInterruptRow[]> {
  return await readRunToolWaits(state.controls?.interrupts, runId);
}

function toolWaitOf(row: StudioInterruptRow): Omit<WaitingToolCall, "arguments"> {
  return { callId: row.key, toolName: row.tool?.toolName ?? row.label ?? "tool", tag: row.tool?.tag ?? null, since: row.createdAt };
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const callRoutes: readonly StudioRoute[] = [
  { method: "GET", path: "/studio/v1/runs/{runId}/calls", group: "api", operationId: "getRunCalls", handle: nodeCalls },
  { method: "GET", path: "/studio/v1/runs/{runId}/trace", group: "api", operationId: "getRunTrace", handle: runTrace },
  { method: "GET", path: "/studio/v1/runs/{runId}/trace-tree", group: "api", operationId: "getRunTraceTree", handle: runTraceTree }
];
