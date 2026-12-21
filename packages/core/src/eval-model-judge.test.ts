import { describe, expect, it } from "vitest";
import { EvalRunner, parseEvalSuite, summarizeEvalSuiteResult } from "./evals.js";
import { createOmega } from "./framework.js";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, ModelProvider, ModelRequest, ModelResponse } from "./types.js";

function stubProvider(id: string, respond: (request: ModelRequest) => string): ModelProvider {
  return {
    id,
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      return {
        content: respond(request),
        finishReason: "stop"
      };
    }
  };
}

describe("Eval model.judge / model-judge evaluator", () => {
  it("grades semantic meaning in EvalRunner using both model.judge and model-judge kinds", async () => {
    const agentProvider = stubProvider("agent-stub", (req) => {
      const user = String(req.messages[req.messages.length - 1]?.content ?? "");
      return user.includes("Paris") ? "France's capital is Paris." : "I do not know.";
    });
    const judgeCalls: ModelRequest[] = [];
    const judgeProvider = stubProvider("judge-stub", (req) => {
      judgeCalls.push(req);
      const prompt = String(req.messages[req.messages.length - 1]?.content ?? "");
      if (prompt.includes("France's capital is Paris.")) {
        return JSON.stringify({ score: 0.95, passed: true, reason: "Correctly identifies Paris as the capital of France." });
      }
      return JSON.stringify({ score: 0.1, passed: false, reason: "Failed to answer the question." });
    });

    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(agentProvider).register(judgeProvider),
      trace: new InMemoryTraceSink()
    });
    const agent: AgentSpec = {
      id: "qa-agent",
      name: "QA Agent",
      model: "agent-stub",
      instructions: "Answer questions."
    };

    const suite = parseEvalSuite({
      id: "semantic-suite",
      passThreshold: 0.8,
      cases: [
        {
          id: "pass-case",
          input: "What is the capital of France (Paris)?",
          judges: [
            {
              id: "meaning-check",
              kind: "model.judge",
              threshold: 0.8,
              params: {
                rubric: "The response must accurately identify Paris as the capital of France.",
                provider: "judge-stub",
                model: "judge-v1"
              }
            }
          ]
        },
        {
          id: "fail-case",
          input: "What is the capital of Mars?",
          judges: [
            {
              id: "alias-check",
              kind: "model-judge",
              threshold: 0.8,
              params: {
                criteria: "Must provide a factual capital city.",
                provider: "judge-stub"
              }
            }
          ]
        }
      ]
    });

    const result = await new EvalRunner({ runtime, agent }).runSuite(suite);
    expect(result.passed).toBe(false);
    expect(result.passedCases).toBe(1);
    expect(result.failedCases).toBe(1);
    expect(result.caseResults[0]?.passed).toBe(true);
    expect(result.caseResults[0]?.score).toBeCloseTo(0.95, 5);
    expect(result.caseResults[0]?.judgeResults[0]?.reason).toContain("Paris");
    expect(result.caseResults[1]?.passed).toBe(false);
    expect(result.caseResults[1]?.score).toBeCloseTo(0.1, 5);
    expect(judgeCalls).toHaveLength(2);
    expect(judgeCalls[0]?.agent.model).toBe("judge-v1");
  });

  it("works through app.evaluate() with an injected judgeProvider and fails closed on unparseable judge output", async () => {
    const app = createOmega({
      providers: [stubProvider("mock", () => "Refactored the function cleanly with O(n) time.")],
      agents: [
        {
          id: "coder",
          name: "Coder",
          model: "mock",
          instructions: "Write clean code."
        }
      ]
    });

    const passingJudge = stubProvider("grader", () => "```json\n{\"score\": 1, \"passed\": true, \"reason\": \"Meets rubric.\"}\n```");
    const passedResult = await app.evaluate(
      {
        id: "app-semantic-pass",
        judges: [{ kind: "model-judge", threshold: 0.9, params: { rubric: "Explains linear time complexity." } }],
        cases: [{ id: "c1", input: "Optimize this loop." }]
      },
      { judgeProvider: passingJudge }
    );
    expect(passedResult.passed).toBe(true);
    expect(passedResult.score).toBe(1);

    const brokenJudge = stubProvider("broken-grader", () => "looks fine to me!");
    const brokenResult = await app.evaluate(
      {
        id: "app-semantic-malformed",
        judges: [{ kind: "model.judge", threshold: 0.5, params: { rubric: "Explains linear time complexity." } }],
        cases: [{ id: "c1", input: "Optimize this loop." }]
      },
      { judgeProvider: brokenJudge }
    );
    expect(brokenResult.passed).toBe(false);
    expect(brokenResult.score).toBe(0);
    expect(brokenResult.caseResults[0]?.judgeResults[0]?.reason).toMatch(/non-JSON|unparseable/i);
  });

  it("rejects model.judge / model-judge specs without a rubric, criteria, or prompt at parse time", () => {
    expect(() =>
      parseEvalSuite({
        id: "bad-judge",
        judges: [{ kind: "model-judge", params: {} }],
        cases: [{ id: "c1", input: "hi" }]
      })
    ).toThrow(/rubric|criteria|prompt/i);
  });

  it("records actual called model, usage, and estimated cost in SDK results and summarizeEvalSuiteResult (AC3)", async () => {
    const app = createOmega({
      providers: [stubProvider("mock", () => "Paris is the capital of France.")],
      agents: [{ id: "qa", name: "QA", model: "mock", instructions: "Answer." }]
    });
    const meteredJudge: ModelProvider = {
      id: "openai:gpt-4o-mini",
      supports: ["text"],
      async generate(): Promise<ModelResponse> {
        return {
          content: JSON.stringify({ score: 1, passed: true, reason: "Accurate." }),
          finishReason: "stop",
          usage: { inputTokens: 1000, outputTokens: 200, totalTokens: 1200 },
          raw: { model: "gpt-4o-mini" }
        };
      }
    };
    const result = await app.evaluate(
      {
        id: "metered-judge-suite",
        judges: [{ id: "j1", kind: "model.judge", threshold: 0.8, params: { rubric: "Names Paris", model: "judge-model-x" } }],
        cases: [{ id: "c1", input: "Capital of France?" }]
      },
      { judgeProvider: meteredJudge }
    );
    const jMeta = result.caseResults[0]?.judgeResults[0]?.metadata as Record<string, unknown>;
    expect(jMeta.model).toBe("gpt-4o-mini");
    expect(jMeta.requestedModel).toBe("judge-model-x");
    expect(jMeta.usage).toEqual({ inputTokens: 1000, outputTokens: 200, totalTokens: 1200 });
    expect(typeof jMeta.estimatedCostUsd).toBe("number");
    expect((jMeta.estimatedCostUsd as number)).toBeGreaterThan(0);

    const summary = summarizeEvalSuiteResult(result) as Record<string, unknown>;
    expect(summary.judgeUsage).toMatchObject({
      calls: 1,
      inputTokens: 1000,
      outputTokens: 200,
      totalTokens: 1200
    });
    const cases = summary.cases as Array<{ judges: Array<{ metadata?: Record<string, unknown> }> }>;
    expect(cases[0]?.judges[0]?.metadata).toMatchObject({
      model: "gpt-4o-mini",
      usage: { inputTokens: 1000, outputTokens: 200, totalTokens: 1200 }
    });
  });

  it("does not fall back to provider.id pricing when the judge ran an unpriced distinct model", async () => {
    const app = createOmega({
      providers: [stubProvider("mock", () => "Paris is the capital of France.")],
      agents: [{ id: "qa", name: "QA", model: "mock", instructions: "Answer." }]
    });
    const routerJudge: ModelProvider = {
      id: "openai:gpt-4o-mini",
      supports: ["text"],
      async generate(): Promise<ModelResponse> {
        return {
          content: JSON.stringify({ score: 1, passed: true, reason: "Accurate." }),
          finishReason: "stop",
          usage: { inputTokens: 1000, outputTokens: 200, totalTokens: 1200 },
          raw: { model: "custom-unpriced-judge-v9" }
        };
      }
    };
    const result = await app.evaluate(
      {
        id: "unpriced-distinct-judge-suite",
        judges: [{ id: "j1", kind: "model.judge", threshold: 0.8, params: { rubric: "Names Paris", model: "custom-unpriced-judge-v9" } }],
        cases: [{ id: "c1", input: "Capital of France?" }]
      },
      { judgeProvider: routerJudge }
    );
    const jMeta = result.caseResults[0]?.judgeResults[0]?.metadata as Record<string, unknown>;
    expect(jMeta.model).toBe("custom-unpriced-judge-v9");
    expect(jMeta.estimatedCostUsd).toBeUndefined();
  });

  it("prices a free judge at $0 and never counts it as unpriced or partial pricing", async () => {
    const app = createOmega({
      providers: [stubProvider("mock", () => "Paris is the capital of France.")],
      agents: [{ id: "qa", name: "QA", model: "mock", instructions: "Answer." }]
    });
    const freeJudge: ModelProvider = {
      id: "local-free-judge",
      supports: ["text"],
      billing: "free",
      async generate(): Promise<ModelResponse> {
        return {
          content: JSON.stringify({ score: 1, passed: true, reason: "Accurate." }),
          finishReason: "stop",
          usage: { inputTokens: 1000, outputTokens: 200, totalTokens: 1200 },
          raw: { model: "custom-local-judge-v1" }
        };
      }
    };
    const result = await app.evaluate(
      {
        id: "free-judge-suite",
        judges: [{ id: "j1", kind: "model.judge", threshold: 0.8, params: { rubric: "Names Paris" } }],
        cases: [{ id: "c1", input: "Capital of France?" }]
      },
      { judgeProvider: freeJudge }
    );
    const jMeta = result.caseResults[0]?.judgeResults[0]?.metadata as Record<string, unknown>;
    expect(jMeta.estimatedCostUsd).toBe(0);
    expect(jMeta.unpriced).toBeUndefined();
    const summary = summarizeEvalSuiteResult(result) as Record<string, unknown>;
    const judgeUsage = summary.judgeUsage as Record<string, unknown>;
    expect(judgeUsage.estimatedCostUsd).toBe(0);
    expect(judgeUsage.unpricedCalls).toBeUndefined();
    expect(judgeUsage.partialPricing).toBeUndefined();
  });

  it("counts a paid judge with usage but no price as unpriced in the suite summary", async () => {
    const app = createOmega({
      providers: [stubProvider("mock", () => "Paris is the capital of France.")],
      agents: [{ id: "qa", name: "QA", model: "mock", instructions: "Answer." }]
    });
    const paidJudge: ModelProvider = {
      id: "openai:gpt-4o-mini",
      supports: ["text"],
      async generate(): Promise<ModelResponse> {
        return {
          content: JSON.stringify({ score: 1, passed: true, reason: "Accurate." }),
          finishReason: "stop",
          usage: { inputTokens: 1000, outputTokens: 200, totalTokens: 1200 },
          raw: { model: "custom-unpriced-judge-v9" }
        };
      }
    };
    const result = await app.evaluate(
      {
        id: "unpriced-summary-suite",
        judges: [{ id: "j1", kind: "model.judge", threshold: 0.8, params: { rubric: "Names Paris" } }],
        cases: [{ id: "c1", input: "Capital of France?" }]
      },
      { judgeProvider: paidJudge }
    );
    const summary = summarizeEvalSuiteResult(result) as Record<string, unknown>;
    expect(summary.judgeUsage).toMatchObject({ unpricedCalls: 1, partialPricing: true });
  });

  it("counts a stored judge result with usage but neither a cost nor an unpriced flag as unpriced", () => {
    const summary = summarizeEvalSuiteResult({
      id: "stored-suite",
      passed: true,
      score: 1,
      passedCases: 1,
      failedCases: 0,
      caseResults: [
        {
          id: "c1",
          input: "q",
          output: {
            runId: "r1",
            traceId: "t1",
            agentId: "a",
            status: "completed",
            content: "a",
            finalOutput: "a",
            finalMessage: { role: "assistant", content: "a" },
            messages: [],
            toolCalls: [],
            toolResults: [],
            durationMs: 1
          },
          passed: true,
          score: 1,
          durationMs: 1,
          judgeResults: [
            {
              id: "j1",
              kind: "model.judge",
              passed: true,
              score: 1,
              metadata: { usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } }
            }
          ]
        }
      ]
    } as unknown as Parameters<typeof summarizeEvalSuiteResult>[0]) as Record<string, unknown>;
    expect(summary.judgeUsage).toMatchObject({ calls: 1, totalTokens: 15, unpricedCalls: 1, partialPricing: true });
    expect((summary.judgeUsage as Record<string, unknown>).estimatedCostUsd).toBeUndefined();
  });
});
