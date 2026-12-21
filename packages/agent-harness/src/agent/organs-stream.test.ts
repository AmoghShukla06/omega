// The organs' own model calls (skeptic, confidence check) stream, and an organ call that errors
// degrades: the run still finishes with its answer and the trace records the organ error.
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { InMemoryTraceSink, type ModelProvider, type ModelRequest, type ModelResponse, type ModelStreamEvent } from "@omega/core";
import { createHarnessAgent } from "./create-harness-agent.js";
import { leanProfile } from "./profiles.js";
import { runVerifiedSocietyTask } from "./verified-society.js";

const ORGAN_IDS = new Set(["harness-skeptic", "harness-metacognition"]);
const socketError = () => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) });

interface Probe { readonly provider: ModelProvider; readonly calls: { method: "generate" | "stream"; agentId: string }[] }

/** The worker answers "ANSWER"; an organ request gets `organ(request)` (a reply, or a thrown error). */
function probe(organ: (request: ModelRequest) => string): Probe {
  const calls: Probe["calls"] = [];
  let workerTurns = 0;
  // The worker's first turn makes one tool call, so the context manager reviews a turn before the answer.
  const worker = (): ModelResponse => (workerTurns += 1) === 1
    ? { content: "", toolCalls: [{ id: "c1", name: "missing_tool", arguments: {} }] } : { content: "ANSWER" };
  const reply = (request: ModelRequest): ModelResponse => ORGAN_IDS.has(request.agent.id) ? { content: organ(request) } : worker();
  return {
    calls,
    provider: {
      id: "probe",
      supports: ["text"],
      async generate(request) {
        calls.push({ method: "generate", agentId: request.agent.id });
        return reply(request);
      },
      async *stream(request): AsyncIterable<ModelStreamEvent> {
        calls.push({ method: "stream", agentId: request.agent.id });
        const response = reply(request);
        yield { kind: "model.stream.completed", response };
      }
    }
  };
}

const task = (id: string) => ({ taskId: id, goal: "Answer ANSWER.", workdir: mkdtempSync(join(tmpdir(), `organs-stream-${id}-`)) });
const skepticOn = () => leanProfile({ organs: { ...leanProfile().organs, adversarialVerify: { maxRetries: 1 } } });
const metacognitionOn = () => leanProfile({ organs: { ...leanProfile().organs, contextManager: { metacognition: true, engageMinTokens: 0, windowMax: 64 } } });
const organCalls = (p: Probe, agentId: string) => p.calls.filter((call) => call.agentId === agentId);

describe("organ model calls stream", () => {
  it("the adversarial skeptic calls stream(), not generate()", async () => {
    const p = probe(() => "VERDICT: CORRECT");
    const result = await createHarnessAgent({ profile: skepticOn(), provider: p.provider, sandboxKind: "local" }).runTask(task("skeptic-stream"));
    expect(result.status).toBe("completed");
    expect(organCalls(p, "harness-skeptic").length).toBeGreaterThan(0);
    expect(organCalls(p, "harness-skeptic").map((call) => call.method)).not.toContain("generate");
  });

  it("the metacognition confidence check calls stream(), not generate()", async () => {
    const p = probe(() => '{"confidence":0.9,"rationale":"ok"}');
    const result = await createHarnessAgent({ profile: metacognitionOn(), provider: p.provider, sandboxKind: "local" }).runTask(task("meta-stream"));
    expect(result.status).toBe("completed");
    expect(organCalls(p, "harness-metacognition").length).toBeGreaterThan(0);
    expect(organCalls(p, "harness-metacognition").map((call) => call.method)).not.toContain("generate");
  });

  it("the verified-society decomposer calls stream(), not generate()", async () => {
    const p = probe(() => "unused");
    const decomposer: ModelProvider = {
      ...p.provider,
      async generate(request) {
        p.calls.push({ method: "generate", agentId: request.agent.id });
        return { content: "- subgoal alpha\n- subgoal beta" };
      },
      async *stream(request): AsyncIterable<ModelStreamEvent> {
        p.calls.push({ method: "stream", agentId: request.agent.id });
        yield { kind: "model.stream.completed", response: { content: "- subgoal alpha\n- subgoal beta" } };
      }
    };
    const runner = async (input: { taskId: string }) => ({ taskId: input.taskId, status: "completed" as const, output: "attempted", turns: 1,
      toolCalls: 0, toolsUsed: [], toolFailures: 0, artifacts: [], startedAtMs: 0, endedAtMs: 1 });
    await runVerifiedSocietyTask({ taskId: "decompose-stream", goal: "the root goal" }, { runner, provider: decomposer, maxDepth: 1 });
    expect(organCalls(p, "harness-verified-decomposer").map((call) => call.method)).toEqual(["stream"]);
  });
});

describe("an organ call that errors degrades, never fails the run", () => {
  it("a skeptic whose every call fails (fetch failed / UND_ERR_SOCKET): the run finishes with its answer and the trace records the error", async () => {
    const p = probe(() => { throw socketError(); });
    const trace = new InMemoryTraceSink();
    const result = await createHarnessAgent({ profile: skepticOn(), provider: p.provider, traceSinks: [trace], sandboxKind: "local" }).runTask(task("skeptic-error"));
    expect(result.status).toBe("completed");
    expect(result.output).toContain("ANSWER");
    expect(organCalls(p, "harness-skeptic").length).toBeGreaterThan(0);
    const verify = trace.events.filter((event) => event.kind.startsWith("model.adversarial_verify."));
    expect(verify.some((event) => JSON.stringify(event.data).includes("adversarial verifier errored"))).toBe(true);
    // The class and code exactly; never the error's message text, anywhere in the trace.
    const refuted = verify.filter((event) => event.kind === "model.adversarial_verify.refuted");
    expect(refuted.length).toBeGreaterThan(0);
    for (const event of refuted) expect((event.data as Record<string, unknown>)["verifierError"]).toBe("TypeError UND_ERR_SOCKET");
    const all = JSON.stringify(trace.events);
    expect(all).not.toContain("fetch failed");
    expect(all).not.toContain("other side closed");
  });

  it("a metacognition provider that throws: the run continues and finishes", async () => {
    const p = probe(() => { throw socketError(); });
    const result = await createHarnessAgent({ profile: metacognitionOn(), provider: p.provider, sandboxKind: "local" }).runTask(task("meta-error"));
    expect(result.status).toBe("completed");
    expect(result.output).toContain("ANSWER");
    expect(organCalls(p, "harness-metacognition").length).toBeGreaterThan(0);
  });
});
