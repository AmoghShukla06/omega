// steps 4 and 5: "asks sent for this request" says how many were sent when the result is read, at every site: a
// collected answer, an answer that settles after another ask went out, two asks that time out together, and a refusal
// (which counts nothing, so it says "still").
import { describe, expect, it } from "vitest";
import {
  InMemoryAskAgentHandleStore,
  askOutcome,
  createAskAgentTools,
  type AskAgentDirectory,
  type AskAgentHandleStore,
  type AskAgentTarget,
  type JsonObject,
  type ToolExecutionContext
} from "./index.js";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const OWN = "from its own memory and tools";
const named = (...names: string[]): AskAgentTarget[] => names.map((name) => ({ id: name.toLowerCase(), name }));
const json = (value: unknown): JsonObject => JSON.parse(JSON.stringify(value)) as JsonObject;
let runs = 0;
const newRun = (): string => `run_tally_${++runs}_${Math.random().toString(36).slice(2, 8)}`;

function bench(targets: readonly AskAgentTarget[], delays: Record<string, number>, options: { timeoutMs?: number; handles?: AskAgentHandleStore } = {}) {
  const directory: AskAgentDirectory = {
    resolve: (ref) => targets.filter((target) => target.id === ref),
    run: async (asked) => {
      await sleep(delays[asked.id] ?? 0);
      return { status: "done", answer: `${asked.name} answers.`, runId: `run_${asked.id}` };
    }
  };
  const handles = options.handles ?? new InMemoryAskAgentHandleStore();
  const [ask, collect] = createAskAgentTools({ directory, handles, limits: { timeoutMs: options.timeoutMs ?? 100, maxPerRun: 2 } });
  const context = (runId: string): ToolExecutionContext =>
    ({ agent: { id: "concierge", name: "Concierge" }, runId, traceId: `trace_${runId}`, sessionId: "tally-session" }) as unknown as ToolExecutionContext;
  const send = async (runId: string, agent: string, extra: JsonObject = {}): Promise<JsonObject> => json(await ask!.execute({ agent, request: "What do you know?", ...extra }, context(runId)));
  const collectOf = async (runId: string, askId: unknown): Promise<JsonObject> => json(await collect!.execute({ askId: String(askId), timeoutMs: 5_000 }, context(runId)));
  return { send, collectOf, handles, scope: { agentId: "concierge", sessionId: "tally-session" } };
}

const answered = (name: string, sent: number): string => `${name} answered ${OWN}.\nDetail: asks sent for this request: ${sent} of 2.`;

describe("asks sent for this request: the count at each site", () => {
  it("an answer that settled before the second ask went out, collected after it, says 2 of 2", async () => {
    const lab = bench(named("Archivist", "Courier"), { archivist: 150 });
    const runId = newRun();
    const first = await lab.send(runId, "archivist");
    expect(first).toMatchObject({ status: "timed_out", asks: { sent: 1, limit: 2 } });
    await sleep(250); // the archivist's answer is in the store before the second ask
    const second = await lab.send(runId, "courier");
    expect(second).toMatchObject({ status: "done", asks: { sent: 2, limit: 2 } });
    const collected = await lab.collectOf(runId, first.askId);
    expect(collected).toMatchObject({ status: "done", answer: "Archivist answers.", asks: { sent: 2, limit: 2 } });
    expect(collected.message).toBe(answered("Archivist", 2));
    expect(askOutcome("ask_agent_result", collected)).toMatchObject({ sent: 2, limit: 2 });
  });

  it("a handle collected after a second ask says 2 of 2", async () => {
    const lab = bench(named("Archivist", "Courier"), { archivist: 20 });
    const runId = newRun();
    const handle = await lab.send(runId, "archivist", { wait: "handle" });
    expect(handle).toMatchObject({ status: "running", asks: { sent: 1, limit: 2 } });
    await sleep(150);
    await lab.send(runId, "courier");
    const collected = await lab.collectOf(runId, handle.askId);
    expect(collected).toMatchObject({ status: "done", asks: { sent: 2, limit: 2 } });
    expect(collected.message).toBe(answered("Archivist", 2));
  });

  it("an answer that settles after the second ask went out says 2 of 2, in the store and when collected", async () => {
    const lab = bench(named("Archivist", "Courier"), { archivist: 300 });
    const runId = newRun();
    const first = await lab.send(runId, "archivist");
    await lab.send(runId, "courier");
    await sleep(400);
    const stored = await lab.handles.get(String(first.askId), lab.scope);
    expect(stored?.result).toMatchObject({ status: "done", asks: { sent: 2, limit: 2 }, message: answered("Archivist", 2) });
    const collected = await lab.collectOf(runId, first.askId);
    expect(collected.message).toBe(answered("Archivist", 2));
  });

  it("two asks sent together that both time out each say 2 of 2", async () => {
    const lab = bench(named("Archivist", "Courier"), { archivist: 400, courier: 400 });
    const runId = newRun();
    const both = await Promise.all([lab.send(runId, "archivist"), lab.send(runId, "courier")]);
    for (const result of both) {
      expect(result).toMatchObject({ status: "timed_out", asks: { sent: 2, limit: 2 } });
      expect(String(result.message).split("\n").at(-1)).toBe("Detail: asks sent for this request: 2 of 2; settings askAgents.timeoutMs, askAgents.maxRunMs.");
    }
  });

  it("two asks sent together that both answer each say 2 of 2", async () => {
    const lab = bench(named("Archivist", "Courier"), { archivist: 30, courier: 60 }, { timeoutMs: 2_000 });
    const runId = newRun();
    const both = await Promise.all([lab.send(runId, "archivist"), lab.send(runId, "courier")]);
    expect(both.map((result) => result.message)).toEqual([answered("Archivist", 2), answered("Courier", 2)]);
    expect(both.map((result) => (result.asks as JsonObject).sent)).toEqual([2, 2]);
  });

  it("a later request that collects an answer says what that request sent", async () => {
    const lab = bench(named("Archivist"), { archivist: 150 });
    const first = await lab.send(newRun(), "archivist");
    await sleep(250);
    const collected = await lab.collectOf(newRun(), first.askId);
    expect(collected).toMatchObject({ status: "done", asks: { sent: 0, limit: 2 } });
    expect(collected.message).toBe(answered("Archivist", 0));
  });

  it("REGRESSION GUARD: a refusal after one ask went out says still 1 of 2, and its asks field says 1", async () => {
    const targets = [...named("Archivist"), { id: "payroll", name: "Payroll", askPolicy: { from: "none" as const } }];
    const lab = bench(targets, { archivist: 300 });
    const runId = newRun();
    await lab.send(runId, "archivist");
    const refused = await lab.send(runId, "payroll");
    expect(refused).toMatchObject({ status: "refused", code: "ask_refused_by_target", asks: { sent: 1, limit: 2 } });
    expect(String(refused.message)).toContain("not counted, asks sent for this request: still 1 of 2;");
  });
});
