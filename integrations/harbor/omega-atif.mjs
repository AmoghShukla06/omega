// Keep Omega's content-part shapes out of Harbor's stricter multimodal schema.
// Text stays readable; other parts retain their data as JSON text.
function messageText(content) {
  return typeof content === "string" ? content : content.map((part) =>
    part.type === "text" ? part.text : JSON.stringify(part)).join("\n");
}

/**
 * Collect one harness task as Harbor 0.24.0 ATIF. Inject the two core detail
 * functions so this module also works beside a deployed harness package.
 * The caller supplies the installed agent version and closes after the run.
 */
export function createAtifRecorder({ agentName = "omega", agentVersion, modelName, core }) {
  if (typeof agentName !== "string" || typeof agentVersion !== "string") {
    throw new TypeError("ATIF requires an agent name and version");
  }
  const releaseDetail = core.registerTraceEventDetailConsumer();
  const steps = [];
  const calls = new Map();
  let sessionId;
  let closed = false;
  const callKey = (event, callId) => JSON.stringify([event.runId, callId]);

  function addStep(event, source, message) {
    sessionId ??= event.runId;
    const step = { step_id: steps.length + 1, timestamp: event.timestamp, source, message };
    steps.push(step);
    return step;
  }

  function addCall(event, step, id, name, args) {
    const call = { tool_call_id: id, function_name: name, arguments: structuredClone(args ?? {}) };
    (step.tool_calls ??= []).push(call);
    const entry = { step, call };
    calls.set(callKey(event, id), entry);
    return entry;
  }

  /** @type {import("@omega/core").TraceSink} */
  const sink = {
    record(event) {
      if (closed) return;
      // Read using the original event identity, before any other sink releases
      // its WeakMap entry. Copy mutable arguments; render content immediately.
      const detail = core.traceEventDetail(event);
      switch (event.kind) {
        case "run.started":
          if (detail?.input !== undefined) addStep(event, "user", messageText(detail.input));
          break;
        case "model.responded": {
          if (!detail?.response) break;
          const step = addStep(event, "agent", messageText(detail.response.content));
          for (const call of detail.response.toolCalls ?? []) {
            addCall(event, step, call.id, call.name, call.arguments);
          }
          break;
        }
        case "tool.started": {
          const { callId, name } = event.data;
          if (typeof callId !== "string" || typeof name !== "string") break;
          const entry = calls.get(callKey(event, callId));
          if (entry) {
            // An approval or middleware may have changed what actually ran.
            if (detail?.arguments !== undefined) entry.call.arguments = structuredClone(detail.arguments);
          } else {
            // Resumed execution can start a tool without a model response.
            addCall(event, addStep(event, "agent", ""), callId, name, detail?.arguments);
          }
          break;
        }
        case "tool.finished": {
          const entry = calls.get(callKey(event, event.data.callId));
          if (!entry) break; // Never emit a dangling Harbor source_call_id.
          const value = detail?.error ?? (detail?.result === undefined ? event.data.error : detail.result);
          const result = { source_call_id: entry.call.tool_call_id };
          if (value !== undefined) result.content = typeof value === "string" ? value : JSON.stringify(value);
          (entry.step.observation ??= { results: [] }).results.push(result);
          break;
        }
        // Requests repeat conversation history; run.finished repeats the final
        // response. Neither is a new step, nor are unrelated telemetry events.
        default:
          break;
      }
    }
  };

  return {
    sink,
    toTrajectory() {
      if (steps.length === 0) return null;
      return structuredClone({
        schema_version: "ATIF-v1.8",
        session_id: sessionId,
        agent: { name: agentName, version: agentVersion,
          ...(modelName === undefined ? {} : { model_name: modelName }) },
        steps
      });
    },
    close() {
      if (closed) return;
      closed = true;
      releaseDetail();
    }
  };
}
