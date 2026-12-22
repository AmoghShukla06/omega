// step 5 words: one status per state, the same in the tool's result, the trace event and the outcome. A limit stop
// (ask_run_limit, ask_depth_limit, ask_concurrency_limit) is `not_sent` with the event agent.ask.not_sent; a refusal by
// the asked agent's settings is `refused` with the event agent.ask.refused. Readers still read an older result or trace
// that kept a limit stop as `refused` with a limit code: as not sent. Scripted directory, no model.
import { describe, expect, it } from "vitest";
import {
  askOutcome,
  askResultLines,
  askTraceLines,
  createAskAgentTools,
  type AskAgentDirectory,
  type AskAgentFrame,
  type AskAgentTarget,
  type JsonObject,
  type ToolExecutionContext,
  type TraceEvent
} from "./index.js";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const json = (value: unknown): JsonObject => JSON.parse(JSON.stringify(value)) as JsonObject;
let runs = 0;
const newRun = (): string => `run_notsent_${++runs}_${Math.random().toString(36).slice(2, 8)}`;

const TARGETS: AskAgentTarget[] = [
  { id: "archivist", name: "Archivist" },
  { id: "courier", name: "Courier" },
  { id: "vault", name: "Vault", askPolicy: { from: "none" } } as AskAgentTarget
];

function bench(options: { maxPerRun?: number; maxConcurrent?: number; frame?: AskAgentFrame; delayMs?: number } = {}) {
  const events: TraceEvent[] = [];
  const directory: AskAgentDirectory = {
    resolve: (ref) => TARGETS.filter((target) => target.id === ref),
    run: async (asked) => {
      await sleep(options.delayMs ?? 0);
      return { status: "done", answer: `${asked.name} answers.`, runId: `run_${asked.id}` };
    }
  };
  const [ask] = createAskAgentTools({
    directory, trace: { record: (event) => { events.push(event); } },
    limits: { timeoutMs: 2_000, maxPerRun: options.maxPerRun ?? 2, ...(options.maxConcurrent !== undefined ? { maxConcurrent: options.maxConcurrent } : {}) },
    ...(options.frame !== undefined ? { frame: options.frame } : {})
  });
  const context = (runId: string, callId: string): ToolExecutionContext =>
    ({ agent: { id: "concierge", name: "Concierge" }, runId, traceId: `trace_${runId}`, sessionId: "notsent-session", toolCallId: callId }) as unknown as ToolExecutionContext;
  const raw = async (runId: string, agent: string, callId: string, extra: JsonObject = {}) =>
    ask!.execute({ agent, request: "What do you know?", ...extra }, context(runId, callId));
  const send = async (runId: string, agent: string, callId: string, extra: JsonObject = {}): Promise<JsonObject> => json(await raw(runId, agent, callId, extra));
  const forModel = (output: unknown) => ask!.projectResultForModel!(output as never) as JsonObject;
  const of = (askId: unknown) => events.filter((event) => event.data.askId === askId);
  return { send, raw, forModel, events, of };
}

describe("a limit stop says not_sent everywhere; a refusal by the asked agent's settings says refused", () => {
  it("the per-run limit: result not_sent, event agent.ask.not_sent, outcome not_sent", async () => {
    const lab = bench({ maxPerRun: 1 });
    const runId = newRun();
    await lab.send(runId, "archivist", "call-1");
    const stopped = await lab.send(runId, "courier", "call-2");
    expect(stopped).toMatchObject({ status: "not_sent", code: "ask_run_limit", agent: { id: "courier", name: "Courier" }, asks: { sent: 1, limit: 1 } });
    expect(lab.of(stopped.askId).map((event) => [event.kind, event.data.status, event.data.code])).toEqual([
      ["agent.ask.started", undefined, undefined], ["agent.ask.not_sent", "not_sent", "ask_run_limit"]
    ]);
    expect(lab.events.some((event) => event.kind === "agent.ask.refused")).toBe(false);
    expect(askOutcome("ask_agent", stopped)).toMatchObject({ status: "not_sent", code: "ask_run_limit", agentId: "courier", open: false });
    // The not-sent event says why, as the result's message does.
    expect(lab.of(stopped.askId).find((event) => event.kind === "agent.ask.not_sent")?.data.reason).toBe(stopped.message);
  });

  it("the per-run limit: the model's copy keeps its next step", async () => {
    const lab = bench({ maxPerRun: 1 });
    const runId = newRun();
    await lab.send(runId, "archivist", "call-1");
    const stopped = lab.forModel(await lab.raw(runId, "courier", "call-2"));
    expect(stopped).toMatchObject({ status: "not_sent", code: "ask_run_limit", nextStep: expect.stringContaining("has sent its 1 ask for this request") });
  });

  it("the depth limit: result not_sent, event agent.ask.not_sent, outcome not_sent", async () => {
    const lab = bench({ frame: { depth: 3, chain: ["planner", "scout", "concierge"], root: { live: 0 } } });
    const stopped = await lab.send(newRun(), "archivist", "call-1");
    expect(stopped).toMatchObject({ status: "not_sent", code: "ask_depth_limit" });
    expect(lab.of(stopped.askId).at(-1)).toMatchObject({ kind: "agent.ask.not_sent", data: { status: "not_sent", code: "ask_depth_limit" } });
    expect(askOutcome("ask_agent", stopped)?.status).toBe("not_sent");
  });

  it("the concurrency limit: result not_sent, event agent.ask.not_sent, outcome not_sent", async () => {
    const lab = bench({ maxConcurrent: 1, delayMs: 200 });
    const runId = newRun();
    await lab.send(runId, "archivist", "call-1", { wait: "handle" });
    const stopped = await lab.send(runId, "courier", "call-2");
    expect(stopped).toMatchObject({ status: "not_sent", code: "ask_concurrency_limit" });
    expect(lab.of(stopped.askId).at(-1)).toMatchObject({ kind: "agent.ask.not_sent", data: { status: "not_sent", code: "ask_concurrency_limit" } });
    expect(askOutcome("ask_agent", stopped)?.status).toBe("not_sent");
    await sleep(250);
  });

  it("REGRESSION GUARD: a refusal by the asked agent's settings stays refused in the result, the event and the outcome", async () => {
    const lab = bench();
    const refused = await lab.send(newRun(), "vault", "call-1");
    expect(refused).toMatchObject({ status: "refused", code: "ask_refused_by_target" });
    expect(lab.of(refused.askId).at(-1)).toMatchObject({ kind: "agent.ask.refused", data: { status: "refused", code: "ask_refused_by_target" } });
    expect(lab.events.some((event) => event.kind === "agent.ask.not_sent")).toBe(false);
    expect(askOutcome("ask_agent", refused)?.status).toBe("refused");
  });

  it("the result's lines say the agent tried to ask, for a not_sent result as for a refused one", async () => {
    const lab = bench({ maxPerRun: 1 });
    const runId = newRun();
    await lab.send(runId, "archivist", "call-1");
    const stopped = await lab.send(runId, "courier", "call-2");
    const lines = askResultLines(stopped, lab.events);
    expect(lines[0]).toBe('Concierge tried to ask Courier: "What do you know?"');
    expect(lines.join("\n")).toContain("Not sent: Concierge had already sent its only ask for this request");
  });

  it("the run's trace lines show a not_sent stop as not sent (this app's limit)", async () => {
    const lab = bench({ maxPerRun: 1 });
    const runId = newRun();
    await lab.send(runId, "archivist", "call-1");
    await lab.send(runId, "courier", "call-2");
    const lines = askTraceLines(lab.events, { runId });
    expect(lines.join("\n")).toContain("1 answered, 1 not sent (limit)");
    expect(lines.some((line) => line.includes("2. Not sent (this app's limit).") && line.includes("Concierge tried to ask Courier"))).toBe(true);
  });

  it("REGRESSION GUARD: an older result or trace that kept a limit stop as refused with a limit code still reads as not sent", () => {
    const older = { askId: "ask_old", status: "refused", code: "ask_run_limit", agent: { id: "courier", name: "Courier" }, message: "Not sent.\nDetail: ask_run_limit." };
    expect(askOutcome("ask_agent", older)?.status).toBe("not_sent");
    const at = (ms: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, 0, ms)).toISOString();
    const event = (kind: string, data: JsonObject, ms: number): TraceEvent => ({ id: `e_${kind}_${ms}`, traceId: "trace_old", runId: "run_old", kind, timestamp: at(ms), data }) as TraceEvent;
    const lines = askTraceLines([
      event("agent.ask.started", { askId: "ask_old", fromAgentName: "Concierge", toAgent: "courier", request: "Hi?" }, 0),
      event("agent.ask.refused", { askId: "ask_old", fromAgentName: "Concierge", toAgentName: "Courier", status: "refused", code: "ask_run_limit", reason: older.message }, 10)
    ], { runId: "run_old" });
    expect(lines.join("\n")).toContain("1 not sent (limit)");
  });
});
