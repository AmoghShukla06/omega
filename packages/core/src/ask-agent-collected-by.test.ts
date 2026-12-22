// step 4: an ask that timed out (or returned a handle) and that a later ask_agent_result call collects is not left
// open. The collecting call records agent.ask.collected on the original ask (the collecting call's id, the original call's
// id, and the milliseconds from the ask's start to the collection), and askOutcome of the original call's result, read
// with those events, says open: false and collectedBy { callId, afterMs }. Scripted directory, no model.
import { describe, expect, it } from "vitest";
import {
  InMemoryAskAgentHandleStore,
  askOutcome,
  createAskAgentTools,
  type AskAgentDirectory,
  type AskAgentTarget,
  type JsonObject,
  type ToolExecutionContext,
  type TraceEvent
} from "./index.js";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const json = (value: unknown): JsonObject => JSON.parse(JSON.stringify(value)) as JsonObject;
let runs = 0;
const newRun = (): string => `run_collected_${++runs}_${Math.random().toString(36).slice(2, 8)}`;

function bench(delays: Record<string, number>) {
  const events: TraceEvent[] = [];
  const targets: AskAgentTarget[] = [{ id: "archivist", name: "Archivist" }, { id: "courier", name: "Courier" }];
  const directory: AskAgentDirectory = {
    resolve: (ref) => targets.filter((target) => target.id === ref),
    run: async (asked) => {
      await sleep(delays[asked.id] ?? 0);
      return { status: "done", answer: `${asked.name} answers.`, runId: `run_${asked.id}` };
    }
  };
  const [ask, collect] = createAskAgentTools({
    directory, handles: new InMemoryAskAgentHandleStore(), trace: { record: (event) => { events.push(event); } }, limits: { timeoutMs: 100, maxPerRun: 4 }
  });
  const context = (runId: string, callId?: string): ToolExecutionContext =>
    ({ agent: { id: "concierge", name: "Concierge" }, runId, traceId: `trace_${runId}`, sessionId: "collected-session", ...(callId !== undefined ? { toolCallId: callId } : {}) }) as unknown as ToolExecutionContext;
  const send = async (runId: string, agent: string, callId: string, extra: JsonObject = {}): Promise<JsonObject> =>
    json(await ask!.execute({ agent, request: "What do you know?", ...extra }, context(runId, callId)));
  const collectOf = async (runId: string, askId: unknown, callId?: string, extra: JsonObject = {}): Promise<JsonObject> =>
    json(await collect!.execute({ askId: String(askId), timeoutMs: 5_000, ...extra }, context(runId, callId)));
  const collected = () => events.filter((event) => event.kind === "agent.ask.collected");
  return { send, collectOf, events, collected };
}

describe("a timed-out ask that a later call collects is recorded as collected on the original call", () => {
  it("timed out, then collected by call-2: the original outcome is open false with collectedBy { call-2, afterMs }", async () => {
    const lab = bench({ archivist: 250 });
    const runId = newRun();
    const before = Date.now();
    const original = await lab.send(runId, "archivist", "call-1");
    expect(original).toMatchObject({ status: "timed_out", open: true });
    expect(askOutcome("ask_agent", original, lab.events)).toMatchObject({ status: "timed_out", open: true });
    expect(askOutcome("ask_agent", original, lab.events)?.collectedBy).toBeUndefined();
    const result = await lab.collectOf(runId, original.askId, "call-2");
    const elapsed = Date.now() - before;
    expect(result).toMatchObject({ status: "done", answer: "Archivist answers." });
    const outcome = askOutcome("ask_agent", original, lab.events);
    expect(outcome).toMatchObject({ status: "timed_out", code: "ask_timeout", agentId: "archivist", open: false, collectedBy: { callId: "call-2", afterMs: expect.any(Number) } });
    // From the original ask's start to the collection: at least the archivist's 250 ms, at most the whole test so far.
    expect(outcome!.collectedBy!.afterMs).toBeGreaterThanOrEqual(240);
    expect(outcome!.collectedBy!.afterMs).toBeLessThanOrEqual(elapsed + 5);
  });

  it("the trace carries agent.ask.collected on the original ask: the collecting call, the original call and afterMs", async () => {
    const lab = bench({ archivist: 200 });
    const runId = newRun();
    const original = await lab.send(runId, "archivist", "call-1");
    await lab.collectOf(runId, original.askId, "call-2");
    expect(lab.collected()).toHaveLength(1);
    expect(lab.collected()[0]).toMatchObject({
      kind: "agent.ask.collected", runId,
      data: { askId: original.askId, callId: "call-2", askCallId: "call-1", afterMs: expect.any(Number), status: "done", fromAgentId: "concierge", toAgentId: "archivist", toAgentName: "Archivist" }
    });
    expect(lab.collected()[0]!.data.afterMs as number).toBeGreaterThan(0);
  });

  it("a handle collected by a later call: the original outcome is open false with collectedBy", async () => {
    const lab = bench({ archivist: 50 });
    const runId = newRun();
    const handle = await lab.send(runId, "archivist", "call-1", { wait: "handle" });
    expect(askOutcome("ask_agent", handle, lab.events)).toMatchObject({ status: "open", open: true });
    await lab.collectOf(runId, handle.askId, "call-7");
    expect(askOutcome("ask_agent", handle, lab.events)).toMatchObject({ status: "open", open: false, collectedBy: { callId: "call-7" } });
  });

  it("REGRESSION GUARD: a status check of an ask still running is not a collection", async () => {
    const lab = bench({ archivist: 300 });
    const runId = newRun();
    const original = await lab.send(runId, "archivist", "call-1");
    const status = await lab.collectOf(runId, original.askId, "call-2", { wait: "status" });
    expect(status).toMatchObject({ status: "running" });
    expect(lab.collected()).toHaveLength(0);
    expect(askOutcome("ask_agent", original, lab.events)).toMatchObject({ open: true });
    await sleep(350);
  });

  it("an ask_agent_result call that came back open (a poll) stays open after a later call collects: collectedBy is on the ask_agent call", async () => {
    const lab = bench({ archivist: 200 });
    const runId = newRun();
    const handle = await lab.send(runId, "archivist", "call-1", { wait: "handle" });
    const poll = await lab.collectOf(runId, handle.askId, "call-3", { timeoutMs: 20 });
    expect(poll).toMatchObject({ status: "running" });
    await lab.collectOf(runId, handle.askId, "call-5");
    expect(lab.collected()).toHaveLength(1);
    expect(askOutcome("ask_agent", handle, lab.events)).toMatchObject({ open: false, collectedBy: { callId: "call-5" } });
    const polled = askOutcome("ask_agent_result", poll, lab.events);
    expect(polled).toMatchObject({ status: "open", open: true });
    expect(polled).not.toHaveProperty("collectedBy");
  });

  it("collected twice: the first collecting call is the one named", async () => {
    const lab = bench({ archivist: 150 });
    const runId = newRun();
    const original = await lab.send(runId, "archivist", "call-1");
    await lab.collectOf(runId, original.askId, "call-2");
    await lab.collectOf(runId, original.askId, "call-3");
    expect(askOutcome("ask_agent", original, lab.events)?.collectedBy?.callId).toBe("call-2");
  });

  it("REGRESSION GUARD: without events, askOutcome reads the result alone, as before", async () => {
    const lab = bench({ archivist: 150 });
    const runId = newRun();
    const original = await lab.send(runId, "archivist", "call-1");
    await lab.collectOf(runId, original.askId, "call-2");
    const alone = askOutcome("ask_agent", original);
    expect(alone).toMatchObject({ status: "timed_out", open: true });
    expect(alone).not.toHaveProperty("collectedBy");
  });

  it("a collection of another ask, or by a call with no id, sets no collectedBy on this one", async () => {
    const lab = bench({ archivist: 150, courier: 150 });
    const runId = newRun();
    const first = await lab.send(runId, "archivist", "call-1");
    const second = await lab.send(runId, "courier", "call-2");
    await lab.collectOf(runId, second.askId, "call-3");
    expect(askOutcome("ask_agent", first, lab.events)).toMatchObject({ open: true });
    expect(askOutcome("ask_agent", second, lab.events)?.collectedBy?.callId).toBe("call-3");
    await lab.collectOf(runId, first.askId);
    expect(askOutcome("ask_agent", first, lab.events)).toMatchObject({ open: true });
    expect(askOutcome("ask_agent", first, lab.events)).not.toHaveProperty("collectedBy");
  });
});
