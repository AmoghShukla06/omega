// A chat reply's tool calls keep every outcome the run recorded, not only the last finished agent step's. An Omega
// Agents turn that stops for approval runs in segments (one agent step each: waiting, then the continuation), and a
// cancelled segment has no finished output. The earlier segments' results must still show (J06 steps 2 and 4): a call
// that failed stays Failed and a call that succeeded stays Succeeded after a later approval, cancel or reload.
import type { JsonObject } from "@omega/core";
import type { StudioRunView } from "@omega/studio-protocol";
import { describe, expect, it, vi } from "vitest";
import { StudioSecretValues } from "../http/redaction.js";
import { replyOf } from "./attempts.js";

const streamedCall = (id: string, name: string): JsonObject => ({
  kind: "workflow.model.stream", nodeId: "agent", turn: 0, modelStream: { kind: "model.stream.tool_call" },
  metadata: { chat: { toolCall: { id, name, arguments: { path: `${id}.txt` } } } }
});
const agentStep = (status: string, output?: JsonObject) => ({ nodeId: "agent", kind: "agent", status, superstep: 0, startedAt: "t", endedAt: "t", input: "x",
  ...(output === undefined ? {} : { output }) });
const view = (status: string, steps: unknown[]) => ({ id: "run-1", status, steps, output: null }) as unknown as StudioRunView;
const failedRead = { id: "prior", name: "file_read", ok: false, error: "No such file: prior.txt" };
const okWrite = { id: "first", name: "file_write", ok: true, content: { written: true } };

describe("a chat reply's tool outcomes across approval segments", () => {
  it("ROW28-R15 skips streamed text redaction when the final output supplies the reply, retaining streamed calls and outcomes", () => {
    const secrets = new StudioSecretValues(["production"]);
    const forms = vi.spyOn(secrets, "forms");
    const redact = vi.spyOn(secrets, "redact");
    const events: JsonObject[] = [
      { kind: "workflow.model.stream", runtimeRunId: "model-run", turn: 0, modelStream: { kind: "model.stream.delta", text: "produc" } },
      streamedCall("first", "file_write"),
      { kind: "workflow.model.stream", runtimeRunId: "model-run", turn: 0, modelStream: { kind: "model.stream.delta", text: "tion" } }
    ];
    const original = JSON.stringify(events);
    const reply = replyOf(view("succeeded", [agentStep("succeeded", { content: "Final production output.", toolResults: [okWrite] })]), events, secrets);
    // The served chat route masks the final projection; replyOf also serves raw execution history.
    expect(reply.text).toBe("Final production output.");
    expect(reply.toolCalls).toEqual([
      { id: "first", name: "file_write", arguments: { path: "first.txt" }, ok: true, result: { written: true }, error: null }
    ]);
    expect(forms).not.toHaveBeenCalled();
    expect(redact).not.toHaveBeenCalled();
    expect(JSON.stringify(events)).toBe(original);
  });

  it("keeps an earlier segment's failed call Failed after a later guarded call is cancelled", () => {
    const reply = replyOf(view("cancelled", [
      agentStep("waiting", { content: "", toolResults: [failedRead], omegaAgentStatus: "suspended" }),
      agentStep("failed")
    ]), [streamedCall("prior", "file_read"), streamedCall("cancel", "file_write")]);
    expect(reply.toolCalls.map((call) => [call.id, call.ok, call.error])).toEqual([
      ["prior", false, "No such file: prior.txt"],
      ["cancel", null, null]
    ]);
  });

  it("keeps the first approval segment's result when the continuation succeeds; the text is the last finished step's", () => {
    const reply = replyOf(view("succeeded", [
      agentStep("waiting", { content: "", toolResults: [okWrite], omegaAgentStatus: "suspended" }),
      agentStep("succeeded", { content: "Both done.", toolResults: [{ id: "second", name: "file_write", ok: true, content: { written: true } }] })
    ]), [streamedCall("first", "file_write"), streamedCall("second", "file_write")]);
    expect(reply.text).toBe("Both done.");
    expect(reply.toolCalls.map((call) => [call.id, call.ok, call.result])).toEqual([
      ["first", true, { written: true }],
      ["second", true, { written: true }]
    ]);
  });

  it("a later segment's outcome for the same call id wins; a call with no outcome anywhere stays without a result", () => {
    const reply = replyOf(view("succeeded", [
      agentStep("waiting", { content: "", toolResults: [{ id: "a", name: "t", ok: false, error: "denied" }] }),
      agentStep("succeeded", { content: "ok", toolResults: [{ id: "a", name: "t", ok: true, content: 1 }] })
    ]), [streamedCall("a", "t"), streamedCall("b", "t")]);
    expect(reply.toolCalls.map((call) => [call.id, call.ok, call.result, call.error])).toEqual([["a", true, 1, null], ["b", null, null, null]]);
  });
});

describe("step 4: a collected ask reads collected in the chat view, in ask and result, whatever order its events came in", () => {
  const ask = (extra: Record<string, unknown>) => ({
    status: "done", code: null, agentId: "travel-desk", agentName: "Travel Desk", sent: 1, limit: 2, runId: "run_desk_1", open: false, ...extra
  });
  const OPEN_ASK = ask({ status: "timed_out", code: "ask_timeout", runId: null, open: true });
  const MESSAGE = "Travel Desk was still working when Trip Planner stopped waiting, 3.0 s after the ask. The ask stayed open for Trip Planner to collect.";
  const OPEN_RESULT: JsonObject = { askId: "a", status: "timed_out", agent: { id: "travel-desk", name: "Travel Desk" }, code: "ask_timeout", open: true, message: MESSAGE };
  /** The shown message once `callId` collected the ask `afterMs` after it was sent (collectedResult). */
  const collectedMessage = (callId: string, seconds: string) =>
    `Travel Desk was still working when Trip Planner stopped waiting, 3.0 s after the ask. The ask stayed open after the timeout. Trip Planner collected the answer in ${callId}, ${seconds} s after the ask.`;
  const DONE_RESULT: JsonObject = { askId: "a", status: "done", agent: { id: "travel-desk", name: "Travel Desk" }, answer: "Hotel Aurora, 3 nights." };
  const finishedCall = (callId: string, toolName: string, extra: Record<string, unknown>): JsonObject => ({
    kind: "studio.tool.finished", nodeId: "agent", metadata: { toolCall: { callId, toolName, source: "model", tag: null, ok: true, error: null, durationMs: 1000, ...extra } }
  } as JsonObject);
  const callOf = (reply: ReturnType<typeof replyOf>, id: string) => reply.toolCalls.find((call) => call.id === id)!;

  it.each(["running", "succeeded"])("round 6: a %s reply keeps the configured wait from the sending call's start", (status) => {
    const askWait = { timeoutMs: 3000, limit: 2 };
    const started: JsonObject = { kind: "studio.tool.started", nodeId: "agent", metadata: { toolCall: {
      callId: "call-1", toolName: "ask_agent", askWait, arguments: { request: "Where did Rowan stay?" }
    } } };
    const reply = replyOf(view(status, status === "succeeded" ? [agentStep("succeeded", { content: "Hotel Aurora.", toolResults: [
      { id: "call-1", name: "ask_agent", ok: true, content: OPEN_RESULT }
    ] })] : []), [
      streamedCall("call-1", "ask_agent"), started,
      finishedCall("call-1", "ask_agent", { ask: OPEN_ASK, result: OPEN_RESULT, durationMs: 4700 }),
      finishedCall("call-2", "ask_agent_result", { ask: ask({}), result: DONE_RESULT, collects: { callId: "call-1", afterMs: 9300 } })
    ]);
    expect(callOf(reply, "call-1")).toHaveProperty("askWait", askWait);
    expect(callOf(reply, "call-2")).not.toHaveProperty("askWait");
  });

  it("step 4: a collect recorded before the asking call's finish still marks the ask collected, in ask and result; the first collect is named", () => {
    const reply = replyOf(view("running", []), [
      finishedCall("call-2", "ask_agent_result", { ask: ask({}), result: DONE_RESULT, collects: { callId: "call-1", afterMs: 900 } }),
      finishedCall("call-3", "ask_agent_result", { ask: ask({}), result: DONE_RESULT, collects: { callId: "call-1", afterMs: 1500 } }),
      finishedCall("call-1", "ask_agent", { ask: OPEN_ASK, result: OPEN_RESULT })
    ]);
    const asked = callOf(reply, "call-1");
    expect(asked.ask).toMatchObject({ status: "timed_out", code: "ask_timeout", open: false, collectedBy: { callId: "call-2", afterMs: 900, status: "done" } });
    expect(asked.result).toEqual({ ...OPEN_RESULT, message: collectedMessage("call-2", "0.9"), open: false, collectedBy: { callId: "call-2", afterMs: 900, status: "done" } });
    // The collecting call's own result is what it was.
    expect(callOf(reply, "call-2").result).toEqual(DONE_RESULT);
  });

  it("step 4: once the run ended, the step's stored result of the collected call reads open false with collectedBy, its status and code as the model was told, its message collected", () => {
    const reply = replyOf(view("succeeded", [agentStep("succeeded", { content: "Hotel Aurora.", toolResults: [
      { id: "call-1", name: "ask_agent", ok: true, content: OPEN_RESULT }, { id: "call-2", name: "ask_agent_result", ok: true, content: DONE_RESULT }
    ] })]), [
      finishedCall("call-1", "ask_agent", { ask: OPEN_ASK, result: OPEN_RESULT }),
      finishedCall("call-2", "ask_agent_result", { ask: ask({}), result: DONE_RESULT, collects: { callId: "call-1", afterMs: 9300 } })
    ]);
    const asked = callOf(reply, "call-1");
    expect(asked.ask).toMatchObject({ status: "timed_out", open: false, collectedBy: { callId: "call-2", afterMs: 9300, status: "done" } });
    expect(asked.result).toMatchObject({ status: "timed_out", code: "ask_timeout", open: false, collectedBy: { callId: "call-2", afterMs: 9300, status: "done" } });
    expect((asked.result as JsonObject).message).toBe(collectedMessage("call-2", "9.3"));
    expect((asked.result as JsonObject).message).not.toMatch(/stayed open for/);
    expect(callOf(reply, "call-2").result).toEqual(DONE_RESULT);
  });

  it("step 4: a later finish of the asking call (a resumed attempt's replay) does not undo its collection", () => {
    const reply = replyOf(view("running", []), [
      finishedCall("call-1", "ask_agent", { ask: OPEN_ASK, result: OPEN_RESULT }),
      finishedCall("call-2", "ask_agent_result", { ask: ask({}), result: DONE_RESULT, collects: { callId: "call-1", afterMs: 900 } }),
      finishedCall("call-1", "ask_agent", { ask: OPEN_ASK, result: OPEN_RESULT })
    ]);
    const asked = callOf(reply, "call-1");
    expect(asked.ask).toMatchObject({ status: "timed_out", open: false, collectedBy: { callId: "call-2", afterMs: 900, status: "done" } });
    expect(asked.result).toEqual({ ...OPEN_RESULT, message: collectedMessage("call-2", "0.9"), open: false, collectedBy: { callId: "call-2", afterMs: 900, status: "done" } });
  });
});
