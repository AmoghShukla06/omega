/** Internal content mapping. No environment reads; evaluation metadata is shared by both wire encoders. */
import { contentText } from "./futureagi-content.js";
import { JSON_TEXT_REDACTION_MAX_CHARS, redactSecretsInJsonText } from "./json-text-redaction.js";
import type { OtlpKeyValue, OtlpSpanEvent } from "./otel-export.js";
import { genAiEvaluationEvents, genAiEvaluationSpanId, jsonNestsTooDeep, traceEventSpanId } from "./otel-genai-spans.js";
import { ownField } from "./own-fields.js";
import { redactSecretsInJsonValue, redactSecretsInText } from "./secret-redaction.js";
import { closesToolCall, findModelCallEnd } from "./trace-call-lifecycle.js";
import { traceEventDetail } from "./trace-detail.js";
import type { ContentPart, JsonObject, JsonValue, MessageRole, ToolCall, TraceEvent } from "./types.js";

const MAX_BYTES = 16 * 1024;
const MARKER = "…[truncated]";

function prefix(text: string, limit: number): string {
  const bytes = Buffer.from(text);
  let end = Math.min(limit, bytes.length);
  while (end > 0 && end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end).toString("utf8");
}

/** `values`: the process's own credential values, masked wherever they appear (a key a tool printed as bare text). */
function redactText(text: string, values: readonly string[] = []): string {
  if (text.length > JSON_TEXT_REDACTION_MAX_CHARS && /^\s*[[{]/.test(text)) return "[redacted oversized JSON]";
  if (jsonNestsTooDeep(text)) return "[redacted deeply nested JSON]"; // the JSON redactor would return it unredacted
  return redactSecretsInText(redactSecretsInJsonText(text), { values });
}

/** Keep valid JSON and UTF-8; shrink string leaves, or use just the marker if structure cannot fit. */
function encode(value: JsonValue, values: readonly string[] = []): string {
  const text = JSON.stringify(redactSecretsInJsonValue(value, { scanValues: false }), (_key, item: unknown) =>
    typeof item === "string" ? redactText(item, values) : item);
  if (Buffer.byteLength(text) <= MAX_BYTES) return text;
  const clean: JsonValue = JSON.parse(text);
  for (let limit = MAX_BYTES / 2; limit >= 1; limit = Math.floor(limit / 2)) {
    const bounded = JSON.stringify(clean, (_key, item: unknown) =>
      typeof item === "string" && Buffer.byteLength(item) > limit ? prefix(item, limit) + MARKER : item);
    if (Buffer.byteLength(bounded) <= MAX_BYTES) return bounded;
  }
  return JSON.stringify(MARKER);
}

function parts(content: string | readonly ContentPart[], values: readonly string[]): JsonObject[] {
  return typeof content === "string" ? [{ type: "text", content: redactText(content, values) }]
    : content.map((part) => ({ type: "text", content: part.type === "event"
      ? `${redactText(part.name, values)}: ${encode(part.payload, values)}` : redactText(contentText([part]), values) }));
}

function message(role: MessageRole, content: string | readonly ContentPart[], values: readonly string[], calls: readonly ToolCall[] = [], id?: string): JsonObject {
  return { role, parts: role === "tool"
    ? [{ type: "tool_call_response", ...(id === undefined ? {} : { id }), response: parts(content, values).map((part) => part.content).join("\n") }]
    : [...parts(content, values), ...calls.map((call) => ({ type: "tool_call", id: call.id, name: call.name, arguments: call.arguments }))] };
}

/** Evaluation scores are OTLP doubles even for 0/1; reasons use the existing redaction/UTF-8 budget. */
export function genAiEvaluationEventsBySpan(events: readonly TraceEvent[], capture = false): Map<string, OtlpSpanEvent[]> {
  const result = new Map<string, OtlpSpanEvent[]>();
  const sorted = [...events].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  const explain = capture ? (value: JsonValue | undefined): string | undefined =>
    typeof value === "string" && !jsonNestsTooDeep(value) ? JSON.parse(encode(value)) as string : undefined : undefined;
  for (const start of sorted) {
    if (start.kind !== "eval.case.finished") continue;
    const evaluations = genAiEvaluationEvents([start], explain);
    result.set(genAiEvaluationSpanId(start), evaluations.map((event) => ({
      name: event.name,
      timeUnixNano: Number.isFinite(Date.parse(event.timestamp)) ? String(BigInt(Date.parse(event.timestamp)) * 1_000_000n) : "0",
      attributes: Object.entries(event.attributes ?? {}).map(([key, value]): OtlpKeyValue => ({
        key, value: typeof value === "number" ? { doubleValue: value } : { stringValue: String(value) }
      }))
    })));
  }
  return result;
}

/**
 * Same pairing and span ids as the canonical mapper; only side-table details can supply content. `secretValues` are the
 * process's own credential values, masked by value as the Future AGI exporter masks them.
 */
export function genAiContentBySpan(events: readonly TraceEvent[], secretValues: readonly string[] = []): Map<string, OtlpKeyValue[]> {
  const result = new Map<string, OtlpKeyValue[]>();
  const sorted = [...events].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  for (const event of sorted) {
    if (event.kind !== "model.requested" && event.kind !== "tool.started") continue;
    const start = traceEventDetail(event);
    const end = event.kind === "model.requested" ? findModelCallEnd(event, sorted) : sorted.find((candidate) => closesToolCall(event, candidate));
    const finish = end && (end.kind === "model.responded" || end.kind === "tool.finished") ? traceEventDetail(end) : undefined;
    const attributes: Record<string, JsonValue | undefined> = {};
    if (event.kind === "model.requested") {
      const messages = start?.messages;
      if (messages !== undefined) {
        attributes["gen_ai.input.messages"] = messages.filter((m) => m.role !== "system").map((m) => message(m.role, m.content, secretValues, m.toolCalls, m.toolCallId));
        const system = messages.filter((m) => m.role === "system").flatMap((m) => parts(m.content, secretValues));
        if (system.length > 0) attributes["gen_ai.system_instructions"] = system;
      }
      const reply = finish?.response;
      if (reply !== undefined) attributes["gen_ai.output.messages"] = [message("assistant", reply.content, secretValues, reply.toolCalls)];
    } else {
      attributes["gen_ai.tool.call.arguments"] = start === undefined ? undefined : ownField(start, "arguments");
      attributes["gen_ai.tool.call.result"] = finish?.error ?? finish?.result;
    }
    result.set(traceEventSpanId(event), Object.entries(attributes).flatMap(([key, value]) => {
      if (value === undefined) return [];
      try { return [{ key, value: { stringValue: encode(value, secretValues) } }]; } catch { return []; } // Telemetry never fails a run.
    }));
  }
  return result;
}
