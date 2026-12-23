// The output record core writes for an agent step, as a workflow whose last step passes it on returns it.
import { type ContentPart, type JsonObject, type RunOutput, runOutputToJson } from "@omega/core";

/** Core's own writer builds the record, so a change to its fields reaches every channel test that uses it. */
export function agentStepRecord(content: string | ContentPart[], agentId = "greeter", outputTruncation?: RunOutput["outputTruncation"]): JsonObject {
  return runOutputToJson({
    id: "run_internal",
    agentId,
    sessionId: "session_internal",
    traceId: "trace_internal",
    content,
    messages: [],
    toolResults: [{ id: "call_internal", name: "lookup", ok: true, content: "3 rows" }],
    learningItems: [],
    memoriesWritten: [],
    ...(outputTruncation === undefined ? {} : { outputTruncation }),
  });
}
/** What a join of two parallel agent steps gives: the first answer was cut at the model's output limit. */
export const joinedRecords = (): JsonObject => ({ inputs: [
  agentStepRecord("Plan A costs", "price_check", { reason: "output_limit", providerStopReason: "max_tokens" }),
  agentStepRecord("Both are legal.", "legal")
] });
