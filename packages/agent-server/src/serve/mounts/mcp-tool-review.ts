import { setTimeout as delay } from "node:timers/promises";
import { canonicalJson, validateAgainstSchema } from "@omega/core";
import { isJsonObject, STUDIO_DECISION_REASON_LIMIT, StudioSchemaError, validateStudioJsonSchema,
  type JsonObject, type StudioInterrupt, type StudioInterruptResolveRequest, type StudioRunView } from "@omega/studio-protocol";
import { listInterrupts, StudioClientError, type StudioClient } from "@omega/studio-protocol/client";
import type { McpFormQuestion } from "./mcp-form-questions.js";

// mcp.ts's 60 s timeout is per upstream fetch, not an overall tools/call limit.
export const MCP_TOOL_SETTLE_MS = 10 * 60_000;
const invalid = () => new Error("Invalid MCP tool review");
const text = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

export async function pendingInterrupts(client: StudioClient, run: StudioRunView): Promise<StudioInterrupt[] | undefined> {
  if (run.approvals?.length) return;
  let pending;
  try { pending = await listInterrupts(client, { status: "pending", runId: run.id }); }
  catch (error) { if (error instanceof StudioClientError && error.status === 404) return; throw error; }
  const rows = pending.interrupts;
  return Array.isArray(rows) && rows.length > 0 && rows.every((row) => row && Object.hasOwn(row, "status") && row.status === "pending" &&
    row.runId === run.id && row.entryId === run.entryId) ? rows : undefined;
}

/**
 * Modern calls stop at a live tool approval, not only when the workflow attempt ends. Studio's join returns only
 * when the run stops executing, and a run whose tool call waits for a person keeps running. So the join races a
 * watcher that starts after 250 ms; when it sees this run's pending tool interrupts it stops the join
 * (`stopJoin` aborts only the join fetch). A join that returns first wins; wait interrupts are read afterward.
 */
export interface SettleHooks {
  /** Aborts only the in-flight /join fetch. */
  stopJoin(): void;
  /** While set, every non-/join upstream read (the watcher's) also carries this signal. */
  watchReads(signal: AbortSignal | undefined): void;
  /** A watcher read error that is the call's answer (a refused authorization), not a transient upstream fault. */
  fatal(error: unknown): boolean;
}
const WATCH_RETRIES = 5;
export async function settle(client: StudioClient, runId: string, signal: AbortSignal, invalidState: () => Error,
  hooks: SettleHooks): Promise<{ run: StudioRunView; interrupts?: StudioInterrupt[] }> {
  const local = new AbortController(), watching = AbortSignal.any([signal, local.signal]);
  let found: { run: StudioRunView; interrupts: StudioInterrupt[] } | undefined, failure: { error: unknown } | undefined;
  // The settle bound, or a watcher failure, ends the call even while the join still waits on its authorization.
  let end!: (why: "expired" | "failed") => void;
  const ended = new Promise<"expired" | "failed">((resolve) => { end = resolve; });
  const expire = () => end("expired");
  if (signal.aborted) expire(); else signal.addEventListener("abort", expire, { once: true });
  hooks.watchReads(watching);
  void (async () => {
    await delay(250, undefined, { signal: watching });
    for (let failures = 0; ;) {
      try {
        const run = await client.getRun(runId);
        if (watching.aborted || run?.id !== runId || !["running", "queued", "waiting"].includes(run.status)) return;
        const interrupts = await pendingInterrupts(client, run);
        if (watching.aborted) return;
        if (interrupts?.every((row) => row.kind === "tool")) { found = { run, interrupts }; hooks.stopJoin(); return; }
        failures = 0;
      } catch (error) {
        if (watching.aborted) return;
        // Without the watcher a pending tool call would hold the join until its fetch timeout: end the call instead.
        if (hooks.fatal(error) || ++failures >= WATCH_RETRIES) { failure = { error }; hooks.stopJoin(); end("failed"); return; }
      }
      await delay(100 * (failures + 1), undefined, { signal: watching });
    }
  })().catch(() => undefined);
  try {
    const joined = client.join(runId).then((run) => ({ run }), (error: unknown) => ({ error }));
    const outcome = await Promise.race([joined, ended]);
    if (outcome === "expired" || signal.aborted) throw invalidState();
    if (outcome === "failed") throw failure!.error;
    if ("error" in outcome) {
      // Only the join fetch's own abort (stopJoin) stands for the watcher's outcome; a refusal or fault propagates.
      if (!isAbort(outcome.error)) throw outcome.error;
      if (failure) throw failure.error;
      if (found) return found;
      throw outcome.error;
    }
    if (!outcome.run || outcome.run.id !== runId) throw invalidState();
    const run = outcome.run, interrupts = run.status === "waiting" ? await pendingInterrupts(client, run) : undefined;
    return { run, ...(interrupts ? { interrupts } : {}) };
  } finally { signal.removeEventListener("abort", expire); local.abort(); hooks.watchReads(undefined); }
}
const isAbort = (error: unknown) => typeof error === "object" && error !== null && (error as { name?: unknown }).name === "AbortError";

/** The schema is snapshotted only for server-side pre-claim edit validation, never exposed as a form field. */
export function toolQuestion(interrupt: StudioInterrupt): McpFormQuestion | undefined {
  const tool = interrupt.tool;
  if (interrupt.kind !== "tool" || interrupt.status !== "pending" || !tool ||
    // A call Studio could not tie to a node is stored with nodeId "" (registry.ts); the interrupt id identifies it.
    ![interrupt.id, tool.toolName, tool.callId].every(text) || typeof interrupt.nodeId !== "string" ||
    typeof interrupt.checkpointId !== "string" ||
    typeof interrupt.reason !== "string" || (tool.risk !== null && typeof tool.risk !== "string") ||
    !isJsonObject(interrupt.input) || (tool.inputSchema !== null && !isJsonObject(tool.inputSchema))) return;
  // The explicit policy takes precedence over the advertised verbs of an older Studio row.
  const policy = interrupt.allowedDecisions, advertised = policy === undefined ? interrupt.decisions : policy;
  if (!Array.isArray(advertised)) return;
  if (policy === undefined && (!advertised.includes("reject") || new Set(advertised).size !== advertised.length ||
    advertised.some((choice) => choice !== "approve" && choice !== "edit" && choice !== "reject" && choice !== "respond"))) return;
  const args = canonicalJson(interrupt.input), approve = advertised.includes("approve");
  // Without an explicit policy, approve includes edited arguments. Remote MCP calls take original arguments only.
  const editable = interrupt.remoteMcp !== true && (advertised.includes("edit") || (approve && policy === undefined));
  const edit = editable && Buffer.byteLength(args, "utf8") <= 16_384;
  const choices = [...(approve ? ["approve"] : []), ...(edit ? ["edit"] : []), ...(advertised.includes("reject") ? ["reject"] : [])];
  if (!choices.length) return;
  return { interruptId: interrupt.id, nodeId: interrupt.nodeId, scalar: false, toolSchema: tool.inputSchema,
    message: `${interrupt.reason.trim() || `Run ${tool.toolName}?`}\n\nTool: ${tool.toolName}${tool.risk ? `\nRisk: ${tool.risk}` : ""}`,
    requestedSchema: { type: "object", required: ["decision"], additionalProperties: false, properties: {
      decision: { type: "string", enum: choices },
      message: { type: "string", maxLength: STUDIO_DECISION_REASON_LIMIT },
      ...(edit ? { args: { type: "string", default: args } } : {})
    } } };
}

/** Called before store.attempt reserves a round, so malformed edits/reasons remain answerable. */
export function toolDecision(form: McpFormQuestion, action: "accept" | "decline" | "cancel", content?: JsonObject): StudioInterruptResolveRequest | undefined {
  if (action === "cancel") return;
  const decision = action === "decline" ? "reject" : content?.decision;
  const properties = form.requestedSchema.properties as JsonObject;
  const choices = (properties.decision as JsonObject).enum as string[];
  if (typeof decision !== "string" || !choices.includes(decision)) throw invalid();
  if (decision === "approve") return { decision: "approve" };
  if (decision === "reject") {
    const reason = action === "decline" ? "Declined by the MCP client." : content?.message;
    // Studio's request parser also limits UTF-16 length, before trimming the reason.
    if (!text(reason) || reason.length > STUDIO_DECISION_REASON_LIMIT) throw invalid();
    return { decision: "reject", reason: reason.trim() };
  }
  if (decision !== "edit" || typeof content?.args !== "string") throw invalid();
  const edits: unknown = JSON.parse(content.args);
  if (!isJsonObject(edits)) throw invalid();
  // Studio treats edits equal to the original arguments as plain approval.
  if (!choices.includes("approve") && canonicalJson(edits) === (properties.args as JsonObject).default) throw invalid();
  const schema = form.toolSchema;
  if (schema === undefined) throw invalid();
  if (schema !== null) {
    // Mirror Studio tool-approvals/decide.ts: the runtime covers keywords outside Studio's subset too.
    try { if (validateStudioJsonSchema(schema, edits).length > 0) throw invalid(); }
    catch (error) { if (!(error instanceof StudioSchemaError)) throw error; }
    if (!validateAgainstSchema(edits, schema).valid) throw invalid();
  }
  return { decision: "approve", edits };
}
