// Tool and model calls in a run's stream: one concern. The workflow step hooks an attempt runs with: each tool call a
// step makes (the model's, inside an agent step, or a tool step's own) becomes `studio.tool.started`, then
// `studio.tool.progress` for what the tool reports, then `studio.tool.finished` with how it ended, all under its call
// id (protocol calls.ts); each model call an agent step makes becomes `studio.model.called` (model-calls.ts). A call
// the model planned that never ran (an approval rejected it, or its arguments were refused) still gets its
// `studio.tool.finished`, with `ran: false` and why, once its turn is committed. The events go through the
// attempt's own event handler, in order, so they are recorded and streamed like the runner's. Arguments and results
// are content: the server keeps them only on the local content lane. An agent step also notes which calls its model
// planned, so a tool approval knows the step it came from. A call that asked first and was approved carries who
// approved it and why (`approval`): on its start, or, for a tool step that asked while it ran, on its end. An
// ask_agent or ask_agent_result call's end carries how the ask went (`ask`, core's askOutcome of the raw result): run
// state, kept on either content lane, so a view shows the ask's outcome and not only that the tool call returned. An
// ask_agent call's start carries how long it waits and the ask limit (`askWait`, from the tool's own askLimits, the
// call's own timeoutMs argument winning): run settings, kept on either content lane. An ask_agent_result call that
// collects the open ask (timed out, or a handle) an earlier ask_agent call of the run sent carries `collects`: that
// call's id and the milliseconds from its start, which the Calls list and the trace tree show on that call's ask. The
// open asks are kept by run, outside the hooks, so a collect in a later attempt (the run resumed after an approval or
// a suspended ask) still names the call that asked; a run that succeeded is forgotten (runs/executor.ts).

import { debuglog, types } from "node:util";
import {
  askAgentToolLimitsOf, askOutcome, type AgentWorkflowStreamEvent, type AgentWorkflowStreamEventKind, type JsonObject, type JsonValue, type ModelStreamEvent, type ToolDefinition, type ToolResult,
  withAgentToolModelObservers, type WorkflowStepHookContext, type WorkflowStepHooks
} from "@omega/core";
import {
  STUDIO_MODEL_CALL_EVENT_KIND, STUDIO_MODEL_DELTA_EVENT_KIND, STUDIO_MODEL_GATEWAY_EVENT_KIND, isJsonObject, studioToolTag,
  type StudioGatewayRequest, type StudioModelCall, type StudioModelDelta, type StudioToolCall,
  type StudioAskCollectedBy, type StudioToolCallEventKind
} from "@omega/studio-protocol";
import type { StudioProviderLookup } from "../prices/local-model.js";
import { noteToolCallStep, takeToolCallApproval } from "../tool-approvals/attempt-scope.js";
import { askIdOf, isAskCollection, scopedToolCallKey } from "./ask-collections.js";
import { studioRunNamespace } from "../stream/modes/subgraph-tap.js";
import { agentToolModelCallRunOptions, DELTA_FLUSH_MS, MAX_CALL_TEXT, modelCallRunOptions, text } from "./model-calls.js";

export interface StudioCallHookOptions {
  /** The attempt's event handler: what it is given is recorded and streamed. */
  readonly emit: (event: AgentWorkflowStreamEvent) => void | Promise<void>;
  /** The tool a name refers to in this entry, for its tag. */
  readonly toolOf: (name: string) => ToolDefinition | undefined;
  readonly now?: () => number;
  /** Record an asked run without reading or binding the asking step’s approval entries. */
  readonly independent?: boolean;
  /** The entry's provider for a model id: a call whose model runs on this machine is marked so (prices/local-model.ts). */
  readonly providerOf?: StudioProviderLookup;
  /** The attempt's ownership check (`StudioAttemptCalls.fence`): a throw stops a planned batch, or the call about to be dispatched. */
  readonly fence?: () => void | Promise<void>;
  /** The daemon's answer byte limit: each agent step without an `outputTruncation` of its own runs with it. */
  readonly outputTruncationBytes?: number;
}

/** The open asks of ask_agent calls, by run and askId: the call that sent each, and when it started. */
type OpenAsk = { readonly callId: string; readonly startedAt: number | undefined };
/** Runs whose open asks are kept, and open asks kept per run; past either, the oldest are forgotten first. */
const MAX_ASK_RUNS = 1_000;
const MAX_OPEN_ASKS_PER_RUN = 1_000;
const openAsks = new Map<string, Map<string, OpenAsk>>();

function noteOpenAsk(runId: string, askId: string, ask: OpenAsk): void {
  const asks = openAsks.get(runId) ?? new Map<string, OpenAsk>();
  openAsks.delete(runId);
  openAsks.set(runId, asks);
  asks.delete(askId);
  asks.set(askId, ask);
  if (asks.size > MAX_OPEN_ASKS_PER_RUN) asks.delete(asks.keys().next().value!);
  if (openAsks.size > MAX_ASK_RUNS) openAsks.delete(openAsks.keys().next().value!);
}

/** The open ask a run's call sent under askId, taken off the store (the first collect is the one named). */
function takeOpenAsk(runId: string, askId: string): OpenAsk | undefined {
  const asks = openAsks.get(runId);
  const asked = asks?.get(askId);
  if (asks === undefined || asked === undefined) return undefined;
  asks.delete(askId);
  if (asks.size === 0) openAsks.delete(runId);
  return asked;
}

/** Forgets a run's open asks: called once the run has succeeded, when no later attempt can collect them. */
export function forgetStudioRunAsks(runId: string): void {
  openAsks.delete(runId);
}

type Kind = StudioToolCallEventKind | typeof STUDIO_MODEL_CALL_EVENT_KIND | typeof STUDIO_MODEL_DELTA_EVENT_KIND | typeof STUDIO_MODEL_GATEWAY_EVENT_KIND;
type Metadata = { toolCall: StudioToolCall } | { modelCall: StudioModelCall; parentToolCallId?: string }
  | { modelDelta: StudioModelDelta } | { gatewayRequest: StudioGatewayRequest };

type StudioCallStepHooks = WorkflowStepHooks & { runWithAgentToolCalls<T>(run: () => Promise<T>): Promise<T> };

export function studioCallStepHooks(options: StudioCallHookOptions): StudioCallStepHooks {
  const now = (Object.hasOwn(options, "now") ? options.now : undefined) ?? Date.now;
  const providerOf = Object.hasOwn(options, "providerOf") ? options.providerOf : undefined;
  const independent = Object.hasOwn(options, "independent") && options.independent === true;
  const startedAt = new Map<string, number>();
  const activeTools = new Map<string, { readonly ctx: WorkflowStepHookContext }>();
  // Length-prefixed so no run id and call id pair collides with another.
  const toolKey = (runId: string, callId: string) => `${runId.length}:${runId}:${callId}`;
  // One queue for every event these hooks emit: a progress update (whose hook is synchronous) is never overtaken
  // by its call's end. The queue never rejects: a failed emit is the attempt's to report, not a call's.
  let queue: Promise<void> = Promise.resolve();
  let failure: { readonly error: unknown } | undefined;
  const send = (kind: Kind, ctx: WorkflowStepHookContext, metadata: Metadata): Promise<void> => {
    const event = {
      kind: kind as unknown as AgentWorkflowStreamEventKind, timestamp: new Date(now()).toISOString(), workflowId: ctx.workflow.id,
      workflowRunId: ctx.workflowRunId, traceId: ctx.traceId, nodeId: ctx.node.id, nodeKind: ctx.node.kind, metadata
    } as unknown as AgentWorkflowStreamEvent;
    queue = queue.then(() => options.emit(event)).catch((error: unknown) => { failure ??= { error }; });
    return queue.then(() => { if (failure !== undefined) throw failure.error; });
  };
  const tool = (kind: StudioToolCallEventKind, ctx: WorkflowStepHookContext, toolCall: StudioToolCall) => send(kind, ctx, { toolCall });
  // The tool's own annotations only (no-proto-reads): inherited ones say nothing about this tool.
  const annotationsOf = (tool: ToolDefinition | undefined) => tool !== undefined && Object.hasOwn(tool, "annotations") ? tool.annotations : undefined;
  const tagOf = (name: string) => studioToolTag(annotationsOf(options.toolOf(name)));
  const timingKey = (ctx: WorkflowStepHookContext, callId: string) => scopedToolCallKey({ workflowRunId: ctx.workflowRunId, nodeId: ctx.node.id }, callId);
  const begin = (ctx: WorkflowStepHookContext, callId: string) => { startedAt.set(timingKey(ctx, callId), now()); };
  const askWaitOf = (toolName: string, args: unknown) => toolName === "ask_agent" ? askWaitFrom(options.toolOf(toolName), args) : {};
  const collecting = (runId: string, toolName: string, args: unknown): Pick<StudioToolCall, "askId"> => {
    const askId = toolName === "ask_agent_result" ? askIdOf(args) : undefined;
    // Keep the join key on either content lane, but only for an open handle this run already recorded.
    return askId !== undefined && openAsks.get(runId)?.has(askId) ? { askId } : {};
  };
  const approved = (callId: string): Pick<StudioToolCall, "approval"> => {
    const approval = independent ? undefined : takeToolCallApproval(callId);
    return approval === undefined ? {} : { approval };
  };
  /** An ask_agent call's open ask is noted; an ask_agent_result call that returned how a noted ask ended collects it. */
  const collects = (runId: string, toolName: string, callId: string, begun: number | undefined, askId: string, open: boolean): StudioAskCollectedBy | undefined => {
    if (toolName === "ask_agent") {
      if (open) noteOpenAsk(runId, askId, { callId, startedAt: begun });
      return undefined;
    }
    const asked = open ? undefined : takeOpenAsk(runId, askId);
    if (asked === undefined) return undefined;
    return { callId: asked.callId, afterMs: asked.startedAt === undefined ? 0 : Math.max(0, now() - asked.startedAt) };
  };
  const finished = (ctx: WorkflowStepHookContext, result: ToolResult, callId: string, toolName: string): Pick<StudioToolCall, "ok" | "error" | "durationMs" | "result" | "ask" | "askId" | "collects"> => {
    const key = timingKey(ctx, callId);
    const begun = startedAt.get(key);
    startedAt.delete(key);
    const durationMs = begun === undefined ? {} : { durationMs: Math.max(0, now() - begun) };
    // An ask's own outcome, from the raw result's structured fields (before the size Studio keeps): run state, not content.
    const ask = result.ok ? askOutcome(toolName, result.content) : undefined;
    // A sent ask with no outcome run ID can still have a retained child. Keep the exact join key on either lane.
    const needsChildLink = toolName === "ask_agent" && ask?.runId === null && ask.status !== "refused" && ask.status !== "not_sent";
    const askId = ask !== undefined && (needsChildLink || ask.open || isAskCollection(toolName, ask)) ? askIdOf(result.content) : undefined;
    const collected = askId === undefined || ask === undefined ? undefined : collects(ctx.workflowRunId, toolName, callId, begun, askId, ask.open);
    const content = result.content ?? null;
    const kept = keptJson(content);
    const answer = ask?.status === "done" && kept !== content && isJsonObject(content) && Object.hasOwn(content, "answer") ? content.answer : undefined;
    return {
      ok: result.ok, error: result.ok ? null : result.error ?? "The tool failed.", ...durationMs,
      result: typeof answer === "string" && isJsonObject(kept) ? { ...kept, answer: answer.slice(0, 200) } : kept,
      ...(ask === undefined ? {} : { ask }), ...(askId === undefined ? {} : { askId }), ...(collected === undefined ? {} : { collects: collected })
    };
  };
  return {
    runWithAgentToolCalls: async (run) => {
      try {
        return await withAgentToolModelObservers(({ runId, toolCallId }) => {
          const key = toolKey(runId, toolCallId);
          const parent = activeTools.get(key);
          if (parent === undefined) return undefined;
          // The step's next send reports the queued failure; the observer must not fail the child run.
          return agentToolModelCallRunOptions((modelCall) => activeTools.get(key) === parent
            ? send(STUDIO_MODEL_CALL_EVENT_KIND, parent.ctx, { modelCall, parentToolCallId: toolCallId }).catch(() => undefined)
            : Promise.resolve(), now);
        }, run);
      } catch (error) {
        if (failure !== undefined) keepEmitFailure(error, failure.error);
        throw error;
      } finally {
        activeTools.clear();
      }
    },
    agentRunOptions: (ctx) => {
      // The calls this step's model planned and which of them ran, so one that never ran is still finished.
      const planned = new Map<string, string>();
      const settled = new Set<string>();
      const models = modelCallRunOptions(ctx, {
        called: (modelCall) => send(STUDIO_MODEL_CALL_EVENT_KIND, ctx, { modelCall }),
        delta: (modelDelta) => send(STUDIO_MODEL_DELTA_EVENT_KIND, ctx, { modelDelta }),
        gateway: (gatewayRequest) => send(STUDIO_MODEL_GATEWAY_EVENT_KIND, ctx, { gatewayRequest })
      }, now, providerOf);
      const nested = nestedDeltas(ctx, (modelDelta) => send(STUDIO_MODEL_DELTA_EVENT_KIND, ctx, { modelDelta }));
      // run option > agent spec > daemon limit: the daemon's limit is the run option only when the spec sets none of its own.
      const daemonLimit = options.outputTruncationBytes !== undefined && !Object.hasOwn(ctx.agent, "outputTruncation")
        ? { outputTruncation: options.outputTruncationBytes } : {};
      return {
        ...daemonLimit,
        onModelStreamEvent: (event, context) => context.ns !== undefined && context.ns.length > 0 ? nested.push(event, context) : models.onModelStreamEvent(event, context),
        onModelResponse: async (response, context) => { await nested.flush(); return models.onModelResponse(response, context); }, onModelFailure: models.onModelFailure,
        onToolPlan: async (calls) => {
          await options.fence?.();
          for (const call of calls) {
            if (!independent) noteToolCallStep(call.id, ctx.node.id);
            planned.set(call.id, call.name);
          }
        },
        onToolExecutionStarted: async (call, context) => {
          await options.fence?.(); // The runtime ignores a throw here but stops before the tool body once the attempt is aborted (the fence aborts it).
          begin(ctx, call.id);
          // A direct call without the runtime's context has no child run to attribute.
          if (context?.runId !== undefined) activeTools.set(toolKey(context.runId, call.id), { ctx });
          return tool("studio.tool.started", ctx, {
            callId: call.id, toolName: call.name, source: "model", tag: tagOf(call.name), arguments: keptObject(call.arguments), ...approved(call.id),
            ...askWaitOf(call.name, call.arguments), ...collecting(ctx.workflowRunId, call.name, call.arguments)
          });
        },
        onToolExecutionSettled: async (result, context) => {
          await nested.flush();
          if (context?.runId !== undefined) activeTools.delete(toolKey(context.runId, result.id));
          settled.add(result.id);
          return tool("studio.tool.finished", ctx, {
            callId: result.id, toolName: result.name, source: "model", tag: tagOf(result.name), ...finished(ctx, result, result.id, result.name)
          });
        },
        onTurnCommitted: async (turn, context) => {
          await models.onTurnCommitted(turn, context);
          for (const [callId, toolName] of planned) {
            if (settled.has(callId)) continue;
            settled.add(callId);
            const answer = turn.messages.find((message) => message.role === "tool" && message.toolCallId === callId);
            const why = answer === undefined ? "The call did not run." : respondedWithInstruction(answer.content) ? RESPONDED_WHY : text(answer.content).slice(0, 2_000);
            await tool("studio.tool.finished", ctx, { callId, toolName, source: "model", tag: tagOf(toolName), ok: false, ran: false, error: why });
          }
        }
      };
    },
    beforeToolNode: async (ctx) => {
      await options.fence?.();
      begin(ctx, ctx.callId);
      activeTools.set(toolKey(ctx.workflowRunId, ctx.callId), { ctx });
      await tool("studio.tool.started", ctx, {
        callId: ctx.callId, toolName: ctx.toolName, source: "node", tag: studioToolTag(annotationsOf(ctx.tool)), arguments: keptObject(ctx.arguments),
        ...approved(ctx.callId), ...(ctx.toolName === "ask_agent" ? askWaitFrom(ctx.tool, ctx.arguments) : {}),
        ...collecting(ctx.workflowRunId, ctx.toolName, ctx.arguments)
      });
    },
    onToolNodeProgress: (ctx, update: JsonValue) => {
      void tool("studio.tool.progress", ctx, {
        callId: ctx.callId, toolName: ctx.toolName, source: "node", tag: studioToolTag(annotationsOf(ctx.tool)), progress: update
      }).catch(() => undefined);
    },
    afterToolNode: (ctx, result) => {
      activeTools.delete(toolKey(ctx.workflowRunId, ctx.callId));
      return tool("studio.tool.finished", ctx, {
        callId: ctx.callId, toolName: ctx.toolName, source: "node", tag: studioToolTag(annotationsOf(ctx.tool)), ...finished(ctx, result, ctx.callId, ctx.toolName),
        ...approved(ctx.callId)
      });
    }
  };
}

const debug = debuglog("omega-studio");

function keepEmitFailure(error: unknown, emitError: unknown): void {
  if (Object.is(error, emitError)) return; // The caller already sees the emit error.
  try {
    if (types.isNativeError(error) && error.cause === undefined && Reflect.defineProperty(error, "cause", {
      value: emitError, configurable: true, writable: true
    })) return;
  } catch { /* Preserve the application error if its cause cannot be read or attached. */ }
  try {
    debug("Studio event emission also failed; preserving the application error.");
  } catch { /* Diagnostics must not replace the application error. */ }
}

/** A value as the event keeps it: itself, or, past the size Studio keeps, a note of how big it was. */
function keptJson(value: JsonValue): JsonValue {
  const json = JSON.stringify(value) ?? "null";
  return json.length <= MAX_CALL_TEXT ? value : { studioTruncated: true, preview: json.slice(0, 2_000), characters: json.length };
}

/** An ask_agent call's wait and the ask limit: the tool's own askLimits, the call's own numeric timeoutMs winning. */
function askWaitFrom(tool: ToolDefinition | undefined, args: unknown): Pick<StudioToolCall, "askWait"> {
  const limits = askAgentToolLimitsOf(tool);
  if (limits === undefined) return {};
  const own = typeof args === "object" && args !== null && Object.hasOwn(args, "timeoutMs") ? (args as { timeoutMs?: unknown }).timeoutMs : undefined;
  const timeoutMs = typeof own === "number" && Number.isFinite(own) && own >= 0 ? own : limits.timeoutMs;
  return { askWait: { timeoutMs, limit: limits.maxPerRun } };
}

function keptObject(value: JsonObject): JsonObject {
  const { callId: _callId, ...args } = value as JsonObject & { callId?: unknown };
  const kept = keptJson(args);
  return typeof kept === "object" && kept !== null && !Array.isArray(kept) ? kept : {};
}

/** The tools an entry's code can call, by name: the workflow's, its agents', then the app's registry. */
export function entryToolLookup(definition: unknown, app: unknown): (name: string) => ToolDefinition | undefined {
  const byName = new Map<string, ToolDefinition>();
  const add = (tools: unknown) => {
    if (Array.isArray(tools)) for (const item of tools as ToolDefinition[]) if (!byName.has(item.name)) byName.set(item.name, item);
  };
  if (definition !== null && typeof definition === "object") {
    const declared = definition as { tools?: unknown; agents?: unknown };
    add(declared.tools);
    if (Array.isArray(declared.agents)) for (const agent of declared.agents as Array<{ tools?: unknown }>) add(agent?.tools);
  }
  const registry = (app as { tools?: { get?: (name: string) => ToolDefinition | undefined } } | undefined)?.tools;
  return (name) => byName.get(name) ?? (typeof registry?.get === "function" ? registry.get(name) : undefined);
}

/**
 * The live text of nested agents' model calls (an agent-as-tool child, a team member) as this step hears it: a few
 * tokens at a time, as the step's own, each under its namespace (where the step's run is, then the forwarded segments).
 * They are no call of this step, so none of them is recorded as one. `flush` sends what is held back.
 */
function nestedDeltas(ctx: WorkflowStepHookContext, send: (delta: StudioModelDelta) => Promise<void>) {
  const pending = new Map<string, { delta: StudioModelDelta; timer: ReturnType<typeof setTimeout> }>();
  const flushKey = (key: string): Promise<void> => {
    const item = pending.get(key);
    if (item === undefined) return Promise.resolve();
    clearTimeout(item.timer); pending.delete(key);
    return send(item.delta);
  };
  return {
    async push(event: ModelStreamEvent, context: { readonly runId: string; readonly model: string; readonly turn: number; readonly ns?: readonly string[]; readonly provisional?: boolean }): Promise<void> {
      const ns = [...(studioRunNamespace(ctx.workflowRunId) ?? []), ...(context.ns ?? [])];
      const key = JSON.stringify([ns, context.runId, context.model, context.turn]);
      if (event.kind === "model.stream.retracted" || event.kind === "model.stream.failed") {
        const item = pending.get(key);
        if (item !== undefined) { clearTimeout(item.timer); pending.delete(key); }
        return;
      }
      if (event.kind !== "model.stream.delta" || event.metadata?.synthetic === true || context.provisional === true) return;
      const piece = text(event.content);
      if (piece === "") return;
      const before = pending.get(key);
      if (before !== undefined) { before.delta = { ...before.delta, text: before.delta.text + piece }; return; }
      const timer = setTimeout(() => { void flushKey(key).catch(() => undefined); }, DELTA_FLUSH_MS);
      timer.unref?.();
      pending.set(key, { timer, delta: { model: context.model, turn: context.turn, text: piece, ns } });
    },
    async flush(): Promise<void> { for (const key of [...pending.keys()]) await flushKey(key); }
  };
}

// a call the reviewer declined with an instruction answers the model with that instruction (Core's tool message
// `{ approval: "responded", response }`); the trace and the call row name the decline without copying the reviewer's text.
const RESPONDED_WHY = "The reviewer declined the call with an instruction for the model.";
function respondedWithInstruction(content: unknown): boolean {
  let value = content;
  if (typeof value === "string") {
    try { value = JSON.parse(value) as unknown; } catch { return false; }
  }
  return value !== null && typeof value === "object" && !Array.isArray(value) && Object.hasOwn(value, "approval")
    && (value as { readonly approval?: unknown }).approval === "responded";
}
