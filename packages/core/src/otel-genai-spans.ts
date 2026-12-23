/**
 * The span mapping behind `toOpenTelemetryGenAISpans` and `toOpenTelemetryGenAIExport` (tracing.ts):
 * trace events to OpenTelemetry GenAI spans, with the event-data filter. Pure: no I/O. tracing.ts keeps
 * the span types and re-exports `toOpenTelemetryGenAISpans`.
 */
import { GEN_AI_CONTENT_ATTRIBUTES } from "./otel-attribute-allowlist.js";
import { embeddingField, embeddingModelId, parseGenAiServerEndpoint } from "./trace-context/embedding-telemetry-fields.js";
import { JSON_TEXT_REDACTION_MAX_CHARS, redactSecretsInJsonText } from "./json-text-redaction.js";
import { jsonNestsTooDeep } from "./json-nesting-depth.js";
import { redactSecretsInText } from "./secret-redaction.js";
import { genAiToken, genAiTokens } from "./runtime-model-response-telemetry.js";
import { ownField, regExpTest } from "./own-fields.js";
import { customSpanData } from "./trace-context/custom-span-data.js";
import { modelCostAttributes, runCostAttributes } from "./otel-genai-cost.js";
import { indexCallEnds } from "./trace-call-lifecycle.js";
import type { OTelGenAISpan, OTelGenAISpanOptions } from "./tracing.js";
import type { JsonObject, JsonValue, TraceEvent, TraceEventKind } from "./types.js";

export { jsonNestsTooDeep } from "./json-nesting-depth.js";

/**
 * Maps trace events to spans. Pure: no I/O.
 *
 * Events are sorted by timestamp. Each run with a `run.started` event gets a root `invoke_agent` span,
 * and each eval suite (a run with `eval.suite.started` and no `run.started`) a root `eval_suite` span,
 * so the suite's point spans have their parent in the output.
 * Each `model.requested` pairs with the next `model.responded` or unretracted `model.stream.failed`
 * of the same run and turn; each
 * `tool.started` pairs with the next `tool.finished` of the same run and call id (by tool name only
 * when one of the two carries no call id). A run-terminal event ends any calls still open in that
 * run as errors, using its timestamp. Each `retriever.started` pairs with the first `retriever.finished` or
 * `retriever.failed` that names it in `startedEventId`, and becomes a `retrieval <retriever>`,
 * `query_transform`, `rerank` or `synthesize` span under the span that was active when it started (the run
 * root when that id is not a span id). Measured `memory.recalled` events become retrieval spans;
 * legacy unmeasured recalls and these events become point spans: `memory.recalled`, `memory.written`,
 * `learning.captured`, `run.queued`, `run.dispatching`, `run.checkpointed`, `run.paused`,
 * `run.resumed`, `run.cancelled`, `workflow.checkpointed`, and every `agent.*`, `eval.*`,
 * `simulation.*`, `optimization.*` and `subagent.*` event. Each `eval.case.finished` also emits a short
 * `evaluate` child with result events, even after its run root was exported. Other kinds produce no span.
 *
 * @param events - Trace events, in any order.
 * @param options - Which event-data keys to keep; every key by default.
 * @returns The spans, root spans first.
 */
export function toOpenTelemetryGenAISpans(events: readonly TraceEvent[], options: OTelGenAISpanOptions = {}): Array<OTelGenAISpan & { readonly traceState?: string }> {
  const keep = eventDataFilter(options.eventDataAllowlist ?? "all");
  const sorted = [...events].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  const rootSpans = rootRunSpans(sorted, keep);
  const spans: OTelGenAISpan[] = [...rootSpans];
  const callEnds = indexCallEnds(sorted), retrieverEnd = indexRetrieverStepEnds(sorted);
  for (const event of sorted) {
    if (event.kind === "eval.case.finished") spans.push(evaluationSpan(event));
    if (event.kind === "model.requested") {
      const response = callEnds.modelCallEnd(event);
      spans.push(modelSpan(event, response, rootSpanId(event.runId)));
    } else if (event.kind === "span.custom") {
      spans.push(customSpan(event, keep));
    } else if (event.kind === "model.embedded") {
      spans.push(embeddingSpan(event, rootSpanId(event.runId)));
    } else if (event.kind === "tool.started") {
      const finished = callEnds.toolCallEnd(event);
      spans.push(toolSpan(event, finished, rootSpanId(event.runId), keep));
    } else if (event.kind === "retriever.started") {
      const ended = retrieverEnd(event);
      spans.push(retrieverSpan(event, ended));
    } else if (isMeasuredRecall(event)) {
      spans.push(retrievalSpan(event, rootSpanId(event.runId)));
    } else if (
      event.kind === "memory.recalled" ||
      event.kind === "memory.procedures.admitted" ||
      event.kind === "memory.written" ||
      event.kind === "learning.captured" ||
      event.kind === "run.queued" ||
      event.kind === "run.dispatching" ||
      event.kind === "run.checkpointed" ||
      event.kind === "run.paused" ||
      event.kind === "run.resumed" ||
      event.kind === "run.cancelled" ||
      event.kind === "agent.contract.evaluated" ||
      event.kind === "agent.contract.policy.evaluated" ||
      event.kind.startsWith("agent.") ||
      event.kind === "workflow.checkpointed" ||
      event.kind.startsWith("eval.") ||
      event.kind.startsWith("simulation.") ||
      event.kind.startsWith("optimization.") ||
      event.kind.startsWith("subagent.")
    ) {
      spans.push(pointSpan(event, rootSpanId(event.runId), keep));
    }
  }

  const parents = new Map(sorted.filter((event) => event.kind === "run.started" || event.kind === "workflow.started")
    .map((event) => [event.runId, Object.hasOwn(event.data, "traceParent") ? objectAttr(event.data.traceParent) : undefined] as const));
  const localIds = new Set(spans.map((span) => span.spanId));
  const sessions = new Map(rootSpans.map((span) => [span.attributes["omega.run.id"], stringAttr(span.attributes["session.id"])]));
  return spans.map((original) => {
    const sessionId = sessions.get(original.attributes["omega.run.id"]);
    const span = sessionId ? { ...original, attributes: { ...original.attributes, "gen_ai.conversation.id": sessionId } } : original;
    const parent = parents.get(stringAttr(span.attributes["omega.run.id"]) ?? "");
    const parentSpanId = stringAttr(parent?.spanId);
    if (parentSpanId === undefined) return span;
    const traceState = stringAttr(parent?.traceState);
    return {
      ...span,
      // A completed custom or retriever child may be exported before its enclosing span completes.
      ...(span.parentSpanId === undefined || (!localIds.has(span.parentSpanId) && !keepsPendingParent(span)) ? { parentSpanId } : {}),
      ...(traceState === undefined ? {} : { traceState })
    };
  });
}

type EventDataFilter = (data: JsonObject) => JsonObject;

// These attributes come only from the agent/tool mapping, never arbitrary event payloads.
const AGENT_TOOL_METADATA_ATTRIBUTES = new Set([
  "gen_ai.agent.id", "gen_ai.agent.name", "gen_ai.agent.description",
  "gen_ai.tool.name", "gen_ai.tool.call.id", "gen_ai.tool.type", "gen_ai.tool.description"
]);

// Set only by the sanitized retrieval mapping; never copied from arbitrary event data.
const RETRIEVAL_ATTRIBUTES = new Set([
  "gen_ai.data_source.id", "omega.retrieval.query_count", "omega.retrieval.document_count",
  "omega.retrieval.retriever", "omega.retrieval.top_k", "omega.retrieval.query_length", "omega.retrieval.input_count"
]);
const EVALUATION_ATTRIBUTES = new Set(["gen_ai.evaluation.name", "gen_ai.evaluation.score.value", "gen_ai.evaluation.score.label"]);

// Only validated usage counts may set these keys, never arbitrary event payloads.
const USAGE_DETAIL_ATTRIBUTES = new Set([
  "gen_ai.usage.cache_read.input_tokens", "gen_ai.usage.cache_write.input_tokens",
  "gen_ai.usage.reasoning.output_tokens"
]);

function eventDataFilter(allowlist: ReadonlySet<string> | "all"): EventDataFilter {
  return (data) => Object.fromEntries(Object.entries(data).filter(([key]) =>
    key !== "gen_ai.response.time_to_first_chunk" && key !== "server.address" && key !== "server.port" &&
    !GEN_AI_CONTENT_ATTRIBUTES.has(key) && !AGENT_TOOL_METADATA_ATTRIBUTES.has(key) && !RETRIEVAL_ATTRIBUTES.has(key) && !EVALUATION_ATTRIBUTES.has(key) &&
    !USAGE_DETAIL_ATTRIBUTES.has(key) && (allowlist === "all" || allowlist.has(key)))) as JsonObject;
}

function rootRunSpans(events: readonly TraceEvent[], keep: EventDataFilter): OTelGenAISpan[] {
  const byRun = new Map<string, TraceEvent[]>();
  for (const event of events) {
    const list = byRun.get(event.runId); if (list) list.push(event); else byRun.set(event.runId, [event]);
  }

  return Array.from(byRun.entries()).flatMap(([runId, runEvents]) => {
    const started = runEvents.find((event) => event.kind === "run.started");
    if (!started) {
      const suite = evalSuiteRootSpan(runId, runEvents, keep);
      return suite ? [suite] : [];
    }

    const failed = [...runEvents].reverse().find((event) => event.kind === "run.failed");
    const finished = [...runEvents].reverse().find((event) => event.kind === "run.finished");
    // No end event: the exporter shipped the trace while the run was still going (idle or too old) or
    // paused, so the span's end time is only the last event seen.
    const partial = failed === undefined && finished === undefined && !runEvents.some((event) => event.kind === "run.cancelled");
    const end = failed ?? finished ?? runEvents[runEvents.length - 1] ?? started;
    const status: OTelGenAISpan["status"] = failed
      ? {
          code: "ERROR",
          ...(stringAttr(failed.data.error) ? { message: redactSecretsInJsonText(redactSecretsInText(stringAttr(failed.data.error)!)) } : {})
        }
      : { code: finished ? "OK" : "UNSET" };
    const agentName = genAiTextAttr(ownAttr(started.data, "agentName"), 128);
    const agentId = stringAttr(ownAttr(started.data, "agentId"));
    return [
      {
        traceId: started.traceId,
        spanId: rootSpanId(runId),
        name: `invoke_agent ${agentId ?? "unknown"}`,
        kind: "INTERNAL",
        startTime: started.timestamp,
        endTime: end.timestamp,
        status,
        attributes: compactAttributes({
          ...runCostAttributes(runEvents, indexCallEnds(runEvents).modelCallEnd),
          "gen_ai.operation.name": "invoke_agent",
          "gen_ai.provider.name": "omega",
          "gen_ai.agent.id": agentId,
          "gen_ai.agent.name": agentName,
          "gen_ai.agent.description": genAiTextAttr(ownAttr(started.data, "agentDescription")),
          "session.id": stringAttr(started.data.sessionId),
          "omega.run.id": runId,
          "omega.trace.id": started.traceId,
          "omega.trace.partial": partial ? true : undefined
        }),
        events: timelineEvents(runEvents, keep)
      }
    ];
  });
}

/** An eval suite records its events under a run of its own with no `run.started`: give it a root. */
function evalSuiteRootSpan(runId: string, runEvents: readonly TraceEvent[], keep: EventDataFilter): OTelGenAISpan | undefined {
  const started = runEvents.find((event) => event.kind === "eval.suite.started");
  if (!started) {
    return undefined;
  }
  const finished = [...runEvents].reverse().find((event) => event.kind === "eval.suite.finished");
  const suiteId = stringAttr(started.data.suiteId);
  return {
    traceId: started.traceId,
    spanId: rootSpanId(runId),
    name: `eval_suite ${suiteId ?? "unknown"}`,
    kind: "INTERNAL",
    startTime: started.timestamp,
    endTime: (finished ?? runEvents[runEvents.length - 1] ?? started).timestamp,
    status: { code: finished ? "OK" : "UNSET" },
    attributes: compactAttributes({
      "gen_ai.operation.name": "eval",
      "gen_ai.provider.name": "omega",
      "gen_ai.agent.id": stringAttr(started.data.agentId),
      "omega.run.id": runId,
      "omega.trace.id": started.traceId
    }),
    events: timelineEvents(runEvents, keep)
  };
}

function timelineEvents(runEvents: readonly TraceEvent[], keep: EventDataFilter): NonNullable<OTelGenAISpan["events"]> {
  return runEvents.map((event) => ({
    name: `omega.${event.kind}`,
    timestamp: event.timestamp,
    attributes: event.kind === "span.custom" ? customSpan(event, keep).attributes
      : event.kind === "model.embedded" ? {} : isMeasuredRecall(event) ? retrievalAttributes(event) : keep(event.data)
  }));
}

function evaluationSpan(event: TraceEvent): OTelGenAISpan {
  const data = Object.hasOwn(event, "data") ? event.data : undefined;
  return {
    traceId: event.traceId, spanId: genAiEvaluationSpanId(event), parentSpanId: rootSpanId(event.runId),
    name: `evaluate ${genAiTextAttr(ownAttr(data, "caseId"), 128) ?? "unknown"}`, kind: "INTERNAL",
    startTime: event.timestamp, endTime: event.timestamp,
    status: { code: typeof ownAttr(data, "error") === "string" ? "ERROR" : "OK" },
    attributes: { "gen_ai.operation.name": "evaluate", "gen_ai.provider.name": "omega", "omega.run.id": event.runId,
      "omega.event.kind": event.kind },
    events: genAiEvaluationEvents([event])
  };
}

/** Internal: distinct from the retained point span; also used by the opt-in content encoder. */
export function genAiEvaluationSpanId(event: TraceEvent): string {
  return `span_${stableId(`${event.id}:evaluation`)}`;
}

/** Internal: reserve the overall result first; each evaluation span has a 64-result budget. */
export function genAiEvaluationEvents(events: readonly TraceEvent[], explain?: (value: JsonValue | undefined) => string | undefined): NonNullable<OTelGenAISpan["events"]> {
  const results: NonNullable<OTelGenAISpan["events"]> = [];
  const add = (event: TraceEvent, data: JsonObject | undefined, idKey: string, failed: boolean) => {
    const name = genAiTextAttr(ownAttr(data, idKey), 128);
    if (name === undefined || results.length >= 64) return;
    const passed = booleanAttr(ownAttr(data, "passed"));
    results.push({ name: "gen_ai.evaluation.result", timestamp: event.timestamp, attributes: compactAttributes({
      "gen_ai.evaluation.name": name,
      "gen_ai.evaluation.score.value": finiteNumberAttr(ownAttr(data, "score")),
      "gen_ai.evaluation.score.label": passed === undefined ? undefined : passed ? "pass" : "fail",
      "gen_ai.evaluation.explanation": explain?.(ownAttr(data, "reason")),
      "error.type": failed || typeof ownAttr(data, "error") === "string" ? "evaluation_error" : undefined
    }) });
  };
  for (const event of events) {
    if (results.length >= 64) break;
    if (event.kind !== "eval.case.finished") continue;
    const data = Object.hasOwn(event, "data") ? event.data : undefined;
    const failed = typeof ownAttr(data, "error") === "string";
    add(event, data, "caseId", failed);
    const judges = ownAttr(data, "judgeResults");
    if (!Array.isArray(judges)) continue;
    for (let index = 0; index < Math.min(judges.length, 64) && results.length < 64; index += 1) {
      if (Object.hasOwn(judges, index)) add(event, objectAttr(judges[index]), "id", failed);
    }
  }
  return results;
}

/** Validate own endpoint fields again at export; imported events are not trusted provider metadata. */
function serverAttributes(data: unknown): JsonObject {
  const address = embeddingField(data, "serverAddress"), port = embeddingField(data, "serverPort");
  if (typeof address !== "string" || address.length > 253 || typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) return {};
  const endpoint = parseGenAiServerEndpoint(`https://${address.includes(":") ? `[${address}]` : address}:${port}`);
  return endpoint?.address === address ? { "server.address": address, "server.port": port } : {};
}

function customSpan(event: TraceEvent, keep: EventDataFilter): OTelGenAISpan {
  const field = (key: string) => ownField(event.data, key);
  const safe = customSpanData(field("name"), field("attributes"));
  const start = stringAttr(field("startTime")), end = stringAttr(field("endTime"));
  const timed = start !== undefined && end !== undefined && Number.isFinite(Date.parse(start))
    && Date.parse(end) >= Date.parse(start) && Date.parse(end) <= Date.parse(event.timestamp);
  const parent = stringAttr(field("parentSpanId"));
  const duration = finiteNumberAttr(field("durationMs"));
  const failed = field("status") === "ERROR";
  return {
    traceId: event.traceId, spanId: eventSpanId(event),
    parentSpanId: parent !== undefined && regExpTest(/^span_[0-9a-f]{8}$/, parent) ? parent : rootSpanId(event.runId),
    name: safe.name, kind: "INTERNAL", startTime: timed ? start : event.timestamp, endTime: timed ? end : event.timestamp,
    status: { code: failed ? "ERROR" : "OK" },
    attributes: compactAttributes({
      ...keep(safe.attributes), "gen_ai.operation.name": "custom", "omega.run.id": event.runId,
      "omega.event.kind": "span.custom", "omega.span.duration_ms": duration !== undefined && duration >= 0 ? duration : undefined,
      "error.type": failed ? "custom_span_error" : undefined
    })
  };
}

function embeddingSpan(event: TraceEvent, parentSpanId: string): OTelGenAISpan {
  const data = embeddingField(event, "data");
  const field = (key: string) => embeddingField(data, key) as JsonValue | undefined;
  const model = embeddingModelId(field("requestModel"));
  const start = stringAttr(field("embeddingStartedAt")), end = stringAttr(field("embeddingEndedAt"));
  const measured = start !== undefined && end !== undefined && Number.isFinite(Date.parse(start)) && Date.parse(end) >= Date.parse(start);
  const failed = field("failed") === true;
  return {
    traceId: event.traceId, spanId: eventSpanId(event), parentSpanId,
    name: `embeddings ${model ?? "model"}`, kind: "CLIENT",
    startTime: measured ? start : event.timestamp, endTime: measured ? end : event.timestamp,
    status: { code: failed ? "ERROR" : "OK" },
    attributes: compactAttributes({
      ...serverAttributes(data),
      "gen_ai.operation.name": "embeddings", "gen_ai.provider.name": genAiToken(field("providerName")),
      "gen_ai.request.model": model, "omega.embeddings.input_count": nonnegativeIntegerAttr(field("inputCount")),
      "gen_ai.usage.input_tokens": nonnegativeIntegerAttr(field("inputTokens")),
      "error.type": failed ? genAiToken(field("errorType"), "error") ?? "embedding_error" : undefined,
      "omega.run.id": event.runId, "omega.event.kind": "model.embedded"
    })
  };
}

function isMeasuredRecall(event: TraceEvent): boolean {
  return event.kind === "memory.recalled" && Object.hasOwn(event.data, "queryCount");
}

/** Only measurements leave a retrieval, including on the root timeline with eventDataAllowlist="all". */
function retrievalAttributes(event: TraceEvent): JsonObject {
  return compactAttributes({
    "gen_ai.operation.name": "retrieval",
    "gen_ai.data_source.id": genAiToken(ownField(event.data, "storeId")),
    "omega.retrieval.query_count": nonnegativeIntegerAttr(ownField(event.data, "queryCount")),
    "omega.retrieval.document_count": nonnegativeIntegerAttr(ownField(event.data, "resultCount")),
    "omega.run.id": genAiToken(event.runId),
    "omega.event.kind": event.kind,
    "error.type": typeof ownField(event.data, "recallError") === "string" ? "retrieval_error" : undefined,
    resultCount: nonnegativeIntegerAttr(ownField(event.data, "resultCount")),
    entryCount: nonnegativeIntegerAttr(ownField(event.data, "entryCount")),
    omitted: nonnegativeIntegerAttr(ownField(event.data, "omitted")),
    count: nonnegativeIntegerAttr(ownField(event.data, "count")),
    blockCount: nonnegativeIntegerAttr(ownField(event.data, "blockCount")),
    latencyMs: nonnegativeIntegerAttr(ownField(event.data, "latencyMs")),
    scopes: genAiTokens(ownField(event.data, "scopes")),
    mode: genAiToken(ownField(event.data, "mode"), "reason")
  });
}

function keepsPendingParent(span: OTelGenAISpan): boolean {
  const kind = ownField(span.attributes, "omega.event.kind");
  return kind === "span.custom" || kind === "retriever.started";
}

/** Pairs a `retriever.started` with the end event that names it; the span id always comes from the started event. */
function closesRetrieverStep(started: TraceEvent, event: TraceEvent): boolean {
  return event.runId === started.runId && (event.kind === "retriever.finished" || event.kind === "retriever.failed") &&
    ownField(event.data, "startedEventId") === started.id;
}

const RETRIEVER_STAGES = new Set(["retrieve", "query_transform", "rerank", "synthesize"]);

function retrieverSpan(started: TraceEvent, ended: TraceEvent | undefined): OTelGenAISpan {
  const field = (key: string) => ownField(started.data, key);
  const endField = (key: string) => ended === undefined ? undefined : ownField(ended.data, key);
  const stageValue = field("stage");
  const stage = typeof stageValue === "string" && RETRIEVER_STAGES.has(stageValue) ? stageValue : "retrieve";
  const rawName = field("retriever");
  const retriever = typeof rawName === "string" && rawName.length <= 64 ? genAiToken(rawName) : undefined;
  const parent = stringAttr(field("parentSpanId"));
  const failed = ended?.kind === "retriever.failed";
  const duration = finiteNumberAttr(endField("durationMs"));
  return {
    traceId: started.traceId, spanId: eventSpanId(started),
    parentSpanId: parent !== undefined && regExpTest(/^span_[0-9a-f]{8}$/, parent) ? parent : rootSpanId(started.runId),
    name: `${stage === "retrieve" ? "retrieval" : stage} ${retriever ?? "retriever"}`, kind: "INTERNAL",
    startTime: started.timestamp, endTime: ended?.timestamp ?? started.timestamp,
    status: { code: failed ? "ERROR" : ended ? "OK" : "UNSET" },
    attributes: compactAttributes({
      "gen_ai.operation.name": stage === "retrieve" ? "retrieval" : stage,
      "omega.retrieval.retriever": retriever,
      "omega.retrieval.top_k": nonnegativeIntegerAttr(field("k")),
      "omega.retrieval.query_length": nonnegativeIntegerAttr(field("queryLength")),
      "omega.retrieval.input_count": nonnegativeIntegerAttr(field("inputCount")),
      "omega.retrieval.document_count": failed ? undefined : nonnegativeIntegerAttr(endField("resultCount")),
      latencyMs: duration !== undefined && duration >= 0 ? Math.round(duration) : undefined,
      "error.type": failed ? "retriever_error" : undefined,
      "omega.run.id": started.runId, "omega.event.kind": "retriever.started"
    })
  };
}

function retrievalSpan(event: TraceEvent, parentSpanId: string): OTelGenAISpan {
  const start = genAiToken(ownField(event.data, "recallStartedAt")) ?? event.timestamp;
  const end = genAiToken(ownField(event.data, "recallEndedAt")) ?? event.timestamp;
  const timed = Number.isFinite(Date.parse(start)) && Date.parse(start) <= Date.parse(end)
    && Date.parse(end) <= Date.parse(event.timestamp);
  return {
    traceId: event.traceId,
    spanId: eventSpanId(event),
    parentSpanId,
    name: `retrieval ${genAiToken(ownField(event.data, "storeId")) ?? "memory"}`,
    kind: "INTERNAL",
    startTime: timed ? start : event.timestamp,
    endTime: timed ? end : event.timestamp,
    status: { code: typeof ownField(event.data, "recallError") === "string" ? "ERROR" : "OK" },
    attributes: retrievalAttributes(event)
  };
}

function modelSpan(request: TraceEvent, response: TraceEvent | undefined, parentSpanId: string): OTelGenAISpan {
  const failed = response !== undefined && response.kind !== "model.responded";
  const route = objectAttr(response?.data.modelRouter);
  const fallbackFailures = stringArrayAttr(route?.fallbackFailures);
  const candidateProviderIds = stringArrayAttr(route?.candidateProviderIds);
  const rankedProviderIds = stringArrayAttr(route?.rankedProviderIds);
  const responseData = response !== undefined && Object.hasOwn(response, "data") ? response.data : undefined;
  const usage = objectAttr(ownAttr(responseData, "usage"));
  const responseKind = response !== undefined && Object.hasOwn(response, "kind") ? response.kind : undefined;
  // A run terminal can close the span, but its aggregate details do not belong to this call.
  const detailUsage = responseKind === "model.responded" || responseKind === "model.stream.failed" ? usage : undefined;
  const outputTokens = nonnegativeIntegerAttr(ownAttr(usage, "outputTokens"));
  const reasoningTokens = nonnegativeIntegerAttr(ownAttr(detailUsage, "reasoningTokens"));
  const firstChunkMs = responseKind === "model.responded" || responseKind === "model.stream.failed"
    ? finiteNumberAttr(ownAttr(responseData, "timeToFirstChunkMs")) : undefined;
  return {
    traceId: request.traceId,
    spanId: eventSpanId(request),
    parentSpanId,
    name: `chat ${stringAttr(request.data.requestModel) ?? stringAttr(request.data.model) ?? "model"}`,
    kind: "CLIENT",
    startTime: request.timestamp,
    endTime: response?.timestamp ?? request.timestamp,
    status: { code: failed ? "ERROR" : response ? "OK" : "UNSET" },
    attributes: compactAttributes({
      ...modelCostAttributes(request, response),
      ...serverAttributes(embeddingField(request, "data")),
      "gen_ai.operation.name": "chat",
      // The vendor that answered (`openai`, `anthropic`, ...), read from the response; `omega` when a
      // trace predates it.
      "gen_ai.provider.name": stringAttr(response?.data.providerName) ?? "omega",
      "gen_ai.request.model": stringAttr(request.data.requestModel) ?? stringAttr(request.data.model),
      "gen_ai.request.max_tokens": nonnegativeIntegerAttr(request.data.maxOutputTokens),
      "gen_ai.request.temperature": finiteNumberAttr(request.data.temperature),
      "gen_ai.request.top_p": finiteNumberAttr(request.data.topP),
      "gen_ai.response.model": stringAttr(response?.data.responseModel),
      "gen_ai.response.id": genAiToken(response?.data.responseId),
      "gen_ai.response.finish_reasons": genAiTokens(response?.data.finishReasons),
      "gen_ai.response.time_to_first_chunk": firstChunkMs !== undefined && firstChunkMs >= 0 ? firstChunkMs / 1000 : undefined,
      "error.type": failed ? genAiToken(response.data.errorClass, "error") ?? genAiToken(response.data.errorCode, "error") ?? "model_error" : undefined,
      "gen_ai.usage.input_tokens": numberAttr(usage?.inputTokens),
      // ModelUsage counts visible output separately; GenAI output includes its reasoning subset.
      "gen_ai.usage.output_tokens": outputTokens === undefined ? undefined : nonnegativeIntegerAttr(outputTokens + (reasoningTokens ?? 0)),
      "gen_ai.usage.total_tokens": numberAttr(usage?.totalTokens),
      "gen_ai.usage.cache_read.input_tokens": positiveIntegerAttr(ownAttr(detailUsage, "cacheReadInputTokens")),
      "gen_ai.usage.cache_write.input_tokens": positiveIntegerAttr(ownAttr(detailUsage, "cacheWriteInputTokens")),
      "gen_ai.usage.reasoning.output_tokens": positiveIntegerAttr(reasoningTokens),
      "omega.run.id": request.runId,
      "omega.turn": numberAttr(request.data.turn),
      "omega.model.provider_id": stringAttr(request.data.providerId),
      "omega.model.required_modalities": stringArrayAttr(request.data.requiredModalities),
      "omega.model.router.id": stringAttr(route?.routerId),
      "omega.model.selected_provider_id": stringAttr(response?.data.selectedProviderId) ?? stringAttr(route?.providerId),
      "omega.model.route.attempt": numberAttr(route?.attempt),
      "omega.model.route.policy_id": stringAttr(route?.policyId),
      "omega.model.route.candidate_provider_ids": candidateProviderIds,
      "omega.model.route.ranked_provider_ids": rankedProviderIds,
      "omega.model.route.fallback_failure_count": fallbackFailures?.length,
      "omega.model.route.fallback_failures": fallbackFailures,
      "omega.model.has_tool_calls": booleanAttr(response?.data.hasToolCalls),
      "omega.model.has_handoff": booleanAttr(response?.data.hasHandoff)
    })
  };
}

function toolSpan(started: TraceEvent, finished: TraceEvent | undefined, parentSpanId: string, keep: EventDataFilter): OTelGenAISpan {
  const abandoned = finished !== undefined && finished.kind !== "tool.finished";
  const annotations = objectAttr(ownAttr(started.data, "annotations")) ?? objectAttr(ownAttr(finished?.data, "annotations"));
  const provenance = objectAttr(ownAttr(annotations, "provenance"));
  const provenanceKind = genAiToken(ownAttr(provenance, "kind"));
  return {
    traceId: started.traceId,
    spanId: eventSpanId(started),
    parentSpanId,
    name: `execute_tool ${stringAttr(started.data.name) ?? "tool"}`,
    kind: "INTERNAL",
    startTime: started.timestamp,
    endTime: finished?.timestamp ?? started.timestamp,
    status: { code: abandoned || finished?.data.ok === false ? "ERROR" : finished ? "OK" : "UNSET" },
    attributes: compactAttributes({
      "gen_ai.operation.name": "execute_tool",
      "gen_ai.provider.name": "omega",
      "gen_ai.tool.name": stringAttr(started.data.name),
      "gen_ai.tool.call.id": genAiToken(ownAttr(started.data, "callId")),
      "gen_ai.tool.type": ["mcp", "a2a", "openapi"].includes(provenanceKind ?? "") ? "extension" : "function",
      "gen_ai.tool.description": genAiTextAttr(ownAttr(started.data, "toolDescription")),
      "error.type": abandoned || finished?.data.ok === false
        ? genAiToken(finished?.data.errorClass, "error") ?? genAiToken(finished?.data.errorCode, "error") ?? "tool_error" : undefined,
      "omega.run.id": started.runId,
      "omega.tool.call_id": stringAttr(started.data.callId),
      "omega.tool.risk": stringAttr(annotations?.risk),
      // Only a tool annotated so: a tool with no `readOnly` or `destructive` annotation gets neither.
      "omega.tool.read_only": booleanAttr(annotations?.readOnly),
      "omega.tool.destructive": booleanAttr(annotations?.destructive),
      "omega.tool.approval.mode": stringAttr(objectAttr(annotations?.approval)?.mode),
      "omega.tool.provenance.kind": provenanceKind,
      "omega.tool.provenance.source": genAiTextAttr(ownAttr(provenance, "source")),
      "omega.tool.provenance.operation_id": genAiToken(ownAttr(provenance, "operationId")),
      "omega.tool.provenance.method": genAiToken(ownAttr(provenance, "method")),
      "omega.tool.provenance.path": genAiTextAttr(ownAttr(provenance, "path"))
    }),
    events: [
      {
        name: "omega.tool.started",
        timestamp: started.timestamp,
        attributes: keep(started.data)
      },
      ...(finished
        ? [
            {
              name: `omega.${finished.kind}`,
              timestamp: finished.timestamp,
              attributes: keep(finished.data)
            }
          ]
        : [])
    ]
  };
}

const POINT_EXCLUDED_ATTRIBUTES = new Set([
  "omega.usage.cost_usd", "omega.usage.cost_complete",
  "error.type", "gen_ai.conversation.id", "gen_ai.response.id", "gen_ai.response.finish_reasons",
  "gen_ai.request.max_tokens", "gen_ai.request.temperature", "gen_ai.request.top_p"
]);

function pointSpan(event: TraceEvent, parentSpanId: string, keep: EventDataFilter): OTelGenAISpan {
  return {
    traceId: event.traceId,
    spanId: eventSpanId(event),
    parentSpanId,
    name: event.kind,
    kind: "INTERNAL",
    startTime: event.timestamp,
    endTime: event.timestamp,
    status: { code: "OK" },
    attributes: compactAttributes({
      ...Object.fromEntries(Object.entries(keep(event.data)).filter(([key]) => !POINT_EXCLUDED_ATTRIBUTES.has(key))),
      "gen_ai.operation.name": pointOperationName(event.kind),
      "gen_ai.provider.name": "omega",
      "omega.run.id": event.runId,
      "omega.event.kind": event.kind
    })
  };
}

function pointOperationName(kind: TraceEventKind): string {
  if (kind.startsWith("memory.")) {
    return "memory";
  }
  if (kind.startsWith("learning.")) {
    return "learning";
  }
  if (kind.startsWith("eval.")) {
    return "eval";
  }
  if (kind.startsWith("simulation.")) {
    return "simulation";
  }
  if (kind.startsWith("optimization.")) {
    return "optimization";
  }
  if (kind.startsWith("subagent.")) {
    return "subagent";
  }
  if (kind.startsWith("run.")) {
    return "durable_run";
  }
  return kind;
}

function rootSpanId(runId: string): string {
  return `span_${stableId(runId)}`;
}

/** Internal: the run id used by async custom-span scopes must match the exporter's root id. */
export function traceRunSpanId(runId: string): string { return rootSpanId(runId); }

/** The span id the exporters give the span an event opens (a tool or model call); public so trace readers can link a traced() span to its parent. */
export function traceEventSpanId(event: TraceEvent): string {
  return eventSpanId(event);
}

function eventSpanId(event: TraceEvent): string {
  return `span_${stableId(event.id)}`;
}

function stableId(value: string): string {
  let hash = 0x811c9dc5;
  for (const char of value) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function compactAttributes(attributes: Record<string, JsonValue | undefined>): JsonObject {
  return Object.fromEntries(Object.entries(attributes).filter(([, value]) => value !== undefined)) as JsonObject;
}

function stringAttr(value: JsonValue | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function ownAttr(data: JsonObject | undefined, key: string): JsonValue | undefined {
  return data !== undefined && Object.hasOwn(data, key) ? data[key] : undefined;
}

/** Internal: fail closed above the JSON redactor's budget or nesting; redact before truncating. */
export function genAiTextAttr(value: unknown, limit = 1024): string | undefined {
  if (typeof value !== "string" || value.length > JSON_TEXT_REDACTION_MAX_CHARS || !value.trim() || jsonNestsTooDeep(value)) return undefined;
  const redacted = redactSecretsInText(value);
  return redacted.length > JSON_TEXT_REDACTION_MAX_CHARS ? undefined : redactSecretsInJsonText(redacted).slice(0, limit);
}

function numberAttr(value: JsonValue | undefined): number | undefined {
  return typeof value === "number" ? value : undefined;
}

function finiteNumberAttr(value: JsonValue | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function nonnegativeIntegerAttr(value: JsonValue | undefined): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function positiveIntegerAttr(value: JsonValue | undefined): number | undefined {
  const count = nonnegativeIntegerAttr(value);
  return count !== undefined && count > 0 ? count : undefined;
}

function booleanAttr(value: JsonValue | undefined): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function stringArrayAttr(value: JsonValue | undefined): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const strings = value.filter((item): item is string => typeof item === "string");
  return strings.length ? strings : undefined;
}

function objectAttr(value: JsonValue | undefined): JsonObject | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
}

// Declared last so the lines above keep their numbers (docs cite them).

/**
 * Same result as `events.find((event) => closesRetrieverStep(started, event))`. The first lookup groups the
 * `retriever.finished` and `retriever.failed` events by run, in list order; a run's first lookup reads their
 * `startedEventId` once and keeps the first end naming each id, so a trace without retriever steps, or a run
 * never looked up, reads no event data. A run with such an end whose `data` is not an object keeps the scan,
 * which reads that `data` (and throws on a missing one) exactly where it always did.
 */
function indexRetrieverStepEnds(events: readonly TraceEvent[]): (started: TraceEvent) => TraceEvent | undefined {
  let endsByRun: Map<string, TraceEvent[]> | undefined;
  const byStartedId = new Map<string, ReadonlyMap<string, TraceEvent> | "scan">();
  const scan = (started: TraceEvent) => events.find((event) => closesRetrieverStep(started, event));
  return (started) => {
    if (typeof started.id !== "string") return scan(started);
    if (endsByRun === undefined) {
      endsByRun = new Map();
      for (const event of events) {
        if (event.kind !== "retriever.finished" && event.kind !== "retriever.failed") continue;
        const list = endsByRun.get(event.runId);
        if (list) list.push(event);
        else endsByRun.set(event.runId, [event]);
      }
    }
    let ends = byStartedId.get(started.runId);
    if (ends === undefined) {
      const runEnds = endsByRun.get(started.runId) ?? [];
      ends = runEnds.some((event) => typeof event.data !== "object" || event.data === null) ? "scan" : firstEndByStartedId(runEnds);
      byStartedId.set(started.runId, ends);
    }
    return ends === "scan" ? scan(started) : ends.get(started.id);
  };
}

function firstEndByStartedId(ends: readonly TraceEvent[]): ReadonlyMap<string, TraceEvent> {
  const first = new Map<string, TraceEvent>();
  for (const event of ends) {
    const startedId = ownField(event.data, "startedEventId");
    if (typeof startedId === "string" && !first.has(startedId)) first.set(startedId, event);
  }
  return first;
}
