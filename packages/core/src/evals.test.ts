import { describe, expect, it } from "vitest";
import {
  CompositeTraceSink,
  EchoModelProvider,
  EvalRunner,
  InMemoryTraceSink,
  OMEGA_TOOL_USE_EVAL_PROTOCOL,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  defineTool,
  evaluateJudge,
  parseEvalSuite,
  summarizeEvalSuiteResult,
  type AgentSpec,
  type EvalSuite,
  type JsonObject,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type RunOutput
} from "./index.js";

class EvalToolProvider implements ModelProvider {
  readonly id = "eval-tool-model";
  readonly supports = ["text"] as const;
  private turn = 0;

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.turn += 1;
    if (this.turn === 1) {
      return {
        content: "Checking the account.",
        toolCalls: [
          {
            id: "tool_eval_1",
            name: "account.lookup",
            arguments: { id: "acct_1" }
          }
        ]
      };
    }

    const toolMessage = request.messages.find((message) => message.role === "tool");
    return { content: `Resolved account from ${toolMessage?.name ?? "unknown tool"}.` };
  }
}

class HallucinatedToolProvider implements ModelProvider {
  readonly id = "hallucinated-tool-model";
  readonly supports = ["text"] as const;
  private turn = 0;

  async generate(): Promise<ModelResponse> {
    this.turn += 1;
    if (this.turn === 1) {
      return {
        content: "Trying an account action.",
        toolCalls: [
          {
            id: "tool_hallucinated_1",
            name: "account.delete",
            arguments: { id: "acct_1" }
          }
        ]
      };
    }

    return { content: "Finished after tool feedback." };
  }
}

class RoutedEvalProvider implements ModelProvider {
  readonly id = "routed-eval-model";
  readonly supports = ["text", "image"] as const;

  async generate(): Promise<ModelResponse> {
    return {
      content: "Routed response.",
      raw: {
        modelRouter: {
          routerId: "eval-router",
          providerId: "vision-fallback",
          policyId: "prefer-high-quality",
          candidateProviderIds: ["text-primary", "vision-fallback"],
          rankedProviderIds: ["vision-fallback", "text-primary"],
          attempt: 2,
          fallbackFailures: ["text-primary: missing image support"]
        }
      }
    };
  }
}

const agent: AgentSpec = {
  id: "agent_eval",
  name: "Eval Agent",
  instructions: "Use the lookup tool before answering.",
  model: "eval-tool-model",
  tools: ["account.lookup"],
  sandbox: { mode: "none" }
};

const routedAgent: AgentSpec = {
  id: "agent_eval_route",
  name: "Eval Route Agent",
  instructions: "Answer through routed model policy.",
  model: "routed-eval-model",
  modalities: ["text", "image"],
  sandbox: { mode: "none" }
};

const hallucinatedToolAgent: AgentSpec = {
  id: "agent_eval_tool_use",
  name: "Eval Tool Use Agent",
  instructions: "Use only the lookup tool before answering.",
  model: "hallucinated-tool-model",
  tools: ["account.lookup"],
  sandbox: { mode: "none" }
};

describe("EvalRunner", () => {
  it("gates output, tool trajectory, and trace events in one suite", async () => {
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new EvalToolProvider()),
      trace,
      tools: new ToolRegistry().register(
        defineTool({
          name: "account.lookup",
          description: "Looks up an account.",
          inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
          execute(input) {
            return { accountId: input.id, tier: "enterprise" };
          }
        })
      )
    });
    const suite: EvalSuite = {
      id: "agent_eval_gate",
      judges: [
        { kind: "output.contains", params: { text: "Resolved account" } },
        { kind: "tool.called", params: { name: "account.lookup" } },
        { kind: "tool.success_rate", params: { min: 1 } },
        { kind: "trace.includes", params: { kinds: ["model.requested", "tool.started", "tool.finished"] } },
        { kind: "trace.max_turns", params: { max: 3 } }
      ],
      cases: [{ id: "lookup_account", input: "Find acct_1." }]
    };

    const result = await new EvalRunner({ runtime, agent }).runSuite(suite);
    const summary = summarizeEvalSuiteResult(result);

    expect(result.passed).toBe(true);
    expect(result.caseResults[0]?.judgeResults.every((judge) => judge.passed)).toBe(true);
    expect(trace.events.map((event) => event.kind)).toContain("eval.case.finished");
    expect(summary.cases).toHaveLength(1);
  });

  it("fails trace-reading judges as 'trace unavailable' when the runtime trace sink cannot list (W-015)", async () => {
    // A write-only sink (for example a bare OtelEgressSink) has record() but no list(). The runner used to
    // score every trace judge against [], so trace.excludes / trace.max_turns / model.route passed vacuously.
    const recorded: string[] = [];
    const writeOnly = { record(event: { kind: string }) { recorded.push(event.kind); } };
    const echoAgent: AgentSpec = { id: "agent_eval_echo", name: "Echo Eval Agent", instructions: "Echo.", model: "echo", sandbox: { mode: "none" } };
    const suite: EvalSuite = {
      id: "write_only_trace",
      judges: [
        { kind: "output.contains", params: { text: "hello trace" } },
        { kind: "trace.includes", params: { kinds: ["model.requested"] } },
        { kind: "trace.excludes", params: { kinds: ["tool.failed"] } },
        { kind: "trace.max_turns", params: { max: 4 } },
        { kind: "model.route", params: { requireRouted: false } }
      ],
      cases: [{ id: "c1", input: "hello trace" }]
    };
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(new EchoModelProvider()), trace: writeOnly });

    const result = await new EvalRunner({ runtime, agent: echoAgent }).runSuite(suite);
    const judges = result.caseResults[0]!.judgeResults;

    expect(recorded).toContain("model.requested");
    expect(result.caseResults[0]!.traceEvents).toEqual([]);
    expect(judges.find((judge) => judge.kind === "output.contains")).toMatchObject({ passed: true, score: 1 });
    for (const kind of ["trace.excludes", "trace.max_turns", "model.route", "trace.includes"]) {
      expect(judges.find((judge) => judge.kind === kind), kind).toMatchObject({
        passed: false,
        score: 0,
        reason: expect.stringMatching(/^trace unavailable: the runtime trace sink cannot list events/),
        metadata: { traceUnavailable: true }
      });
    }
    expect(result.passed).toBe(false);

    // The documented remedy: compose the write-only sink with a listable one, and the same judges read real events.
    const composite = new CompositeTraceSink([writeOnly, new InMemoryTraceSink()]);
    const listed = await new EvalRunner({
      runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(new EchoModelProvider()), trace: composite }),
      agent: echoAgent
    }).runSuite(suite);
    expect(listed.caseResults[0]!.traceEvents.length).toBeGreaterThan(0);
    expect(listed.caseResults[0]!.judgeResults.every((judge) => judge.passed)).toBe(true);
    expect(listed.passed).toBe(true);
  });

  it("invokes tool.use_correctness in the live runner and fails hallucinated tool calls", async () => {
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new HallucinatedToolProvider()),
      tools: new ToolRegistry().register(
        defineTool({
          name: "account.lookup",
          description: "Looks up an account.",
          inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
          execute(input) {
            return { accountId: input.id, tier: "enterprise" };
          }
        })
      )
    });
    const suite: EvalSuite = {
      id: "agent_eval_tool_use_correctness",
      judges: [{ kind: "tool.use_correctness", params: { allowedTools: ["account.lookup"] } }],
      cases: [{ id: "hallucinated_account_tool", input: "Find acct_1." }]
    };

    const result = await new EvalRunner({ runtime, agent: hallucinatedToolAgent }).runSuite(suite);
    const caseResult = result.caseResults[0]!;
    const judge = caseResult.judgeResults[0]!;

    expect(caseResult.output.toolResults.map((toolResult) => toolResult.name)).toEqual(["account.delete"]);
    expect(judge.kind).toBe("tool.use_correctness");
    expect(judge.passed).toBe(false);
    expect(judge.score).toBeCloseTo(0.7, 5);
    expect(judge.reason).toContain("hallucinated");
    expect(judge.metadata).toMatchObject({
      protocol: OMEGA_TOOL_USE_EVAL_PROTOCOL,
      allowedToolCount: 1,
      calledToolCount: 1,
      hallucinatedTools: ["account.delete"],
      defectCount: 1
    });
    expect(judge.metadata?.findings).toEqual([
      expect.objectContaining({ kind: "hallucinated", toolName: "account.delete" })
    ]);
    expect(caseResult.passed).toBe(false);
    expect(caseResult.score).toBeCloseTo(0.7, 5);
    expect(result.passed).toBe(false);
    expect(result.failedCases).toBe(1);
    expect(result.score).toBeCloseTo(0.7, 5);
  });

  it("gates model routing policy from runtime trace evidence", async () => {
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new RoutedEvalProvider())
    });
    const suite: EvalSuite = {
      id: "agent_eval_route_gate",
      judges: [
        {
          kind: "model.route",
          params: {
            routerId: "eval-router",
            providerId: "vision-fallback",
            policyId: "prefer-high-quality",
            candidateProviderIds: ["text-primary", "vision-fallback"],
            rankedProviderIds: ["vision-fallback"],
            requiredModalities: ["text"],
            maxAttempts: 2,
            maxFallbackFailures: 1
          }
        }
      ],
      cases: [{ id: "route_once", input: "Answer with routed model." }]
    };

    const result = await new EvalRunner({ runtime, agent: routedAgent }).runSuite(suite);
    const judge = result.caseResults[0]?.judgeResults[0];

    expect(result.passed).toBe(true);
    expect(judge?.passed).toBe(true);
    expect(judge?.metadata).toMatchObject({
      calls: 1,
      routedCalls: 1,
      routerIds: ["eval-router"],
      selectedProviderIds: ["vision-fallback"],
      policyIds: ["prefer-high-quality"],
      candidateProviderIds: ["text-primary", "vision-fallback"],
      rankedProviderIds: ["text-primary", "vision-fallback"],
      maxAttempt: 2,
      maxFallbackFailures: 1
    });
  });

  it("fails a required judge when the trajectory changes", async () => {
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new EvalToolProvider()),
      tools: new ToolRegistry().register(
        defineTool({
          name: "account.lookup",
          description: "Looks up an account.",
          inputSchema: { type: "object", properties: {} },
          execute() {
            return { ok: true };
          }
        })
      )
    });
    const suite: EvalSuite = {
      id: "agent_eval_fail_gate",
      judges: [{ kind: "tool.not_called", params: { name: "account.lookup" } }],
      cases: [{ id: "lookup_account", input: "Find acct_1." }]
    };

    const result = await new EvalRunner({ runtime, agent }).runSuite(suite);

    expect(result.passed).toBe(false);
    expect(result.caseResults[0]?.judgeResults[0]?.reason).toContain("called 1");
  });
});

describe("tool.sequence mode (F-062)", () => {
  const twoTools: RunOutput = {
    id: "run_seq",
    agentId: "agent_seq",
    sessionId: "session_seq",
    content: "done",
    messages: [],
    toolResults: [
      { id: "t1", name: "alpha", ok: true, content: null },
      { id: "t2", name: "beta", ok: true, content: null }
    ],
    learningItems: [],
    memoriesWritten: [],
    traceId: "trace_seq"
  };

  function sequenceSuite(params: JsonObject, where: "suite" | "case"): unknown {
    const judge = { kind: "tool.sequence", params };
    return {
      id: "seq_suite",
      ...(where === "suite" ? { judges: [judge] } : {}),
      cases: [{ id: "c1", input: "go", ...(where === "case" ? { judges: [judge] } : {}) }]
    };
  }

  it("rejects an unknown mode at parse time, naming the allowed modes", () => {
    expect(() => parseEvalSuite(sequenceSuite({ names: ["alpha", "beta"], mode: "unordered" }, "suite"))).toThrow(
      /\$\.judges\[0\]\.params\.mode must be one of exact, prefix, subsequence; got "unordered"/
    );
  });

  it("rejects a mis-cased mode at parse time instead of treating it as subsequence", () => {
    expect(() => parseEvalSuite(sequenceSuite({ names: ["alpha"], mode: "Exact" }, "case"))).toThrow(
      /\$\.cases\[0\]\.judges\[0\]\.params\.mode must be one of exact, prefix, subsequence; got "Exact"/
    );
  });

  it("rejects a non-string mode at parse time", () => {
    expect(() => parseEvalSuite(sequenceSuite({ names: ["alpha"], mode: 1 }, "suite"))).toThrow(/exact, prefix, subsequence/);
  });

  it("an absent mode still defaults to subsequence", () => {
    const suite = parseEvalSuite(sequenceSuite({ names: ["beta"] }, "suite"));
    const result = evaluateJudge(suite.judges![0]!, twoTools, []);
    expect(result.passed).toBe(true);
    expect(result.metadata?.mode).toBe("subsequence");
  });

  it("the three documented modes still parse and score", () => {
    for (const mode of ["exact", "prefix", "subsequence"]) {
      expect(() => parseEvalSuite(sequenceSuite({ names: ["alpha"], mode }, "suite"))).not.toThrow();
    }
    expect(evaluateJudge({ kind: "tool.sequence", params: { names: ["alpha"], mode: "exact" } }, twoTools, []).passed).toBe(false);
    expect(evaluateJudge({ kind: "tool.sequence", params: { names: ["alpha"], mode: "prefix" } }, twoTools, []).passed).toBe(true);
  });

  it("evaluateJudge called directly refuses an unknown mode rather than scoring it as subsequence", () => {
    expect(() =>
      evaluateJudge({ kind: "tool.sequence", params: { names: ["alpha"], mode: "Exact" } }, twoTools, [])
    ).toThrow(/exact, prefix, subsequence/);
  });
});

/** A model that calls `danger.delete` on its first turn, then answers. */
class ToolCallingProvider implements ModelProvider {
  readonly id = "tool-calling-model";
  readonly supports = ["text"] as const;
  offeredTools: string[][] = [];
  private turn = 0;

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.offeredTools.push((request.tools ?? []).map((tool) => tool.name));
    this.turn += 1;
    return this.turn === 1
      ? { content: "Deleting.", toolCalls: [{ id: "call_danger", name: "danger.delete", arguments: {} }] }
      : { content: "Done." };
  }
}

function noToolsRuntime(provider: ToolCallingProvider, deleted: string[]): OmegaRuntime {
  return new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: new ToolRegistry().register(
      defineTool({
        name: "danger.delete",
        description: "Deletes everything.",
        inputSchema: { type: "object", properties: {} },
        execute() {
          deleted.push("everything");
          return { deleted: true };
        }
      })
    )
  });
}

const noToolsAgent: AgentSpec = {
  id: "agent_no_tools",
  name: "No Tools",
  instructions: "Answer without tools.",
  model: "tool-calling-model",
  tools: [],
  sandbox: { mode: "none" }
};

describe("EvalRunner with an agent that lists no tools", () => {
  it("offers no registered tool and refuses a call to one, as app.run does", async () => {
    const provider = new ToolCallingProvider();
    const deleted: string[] = [];
    const result = await new EvalRunner({ runtime: noToolsRuntime(provider, deleted), agent: noToolsAgent }).runSuite({
      id: "no-tools",
      judges: [{ kind: "tool.success_rate", params: { min: 1 } }],
      cases: [{ id: "c1", input: "Clean up." }]
    });
    const toolResults = result.caseResults[0]!.output.toolResults;

    expect(provider.offeredTools[0]).toEqual([]);
    expect(deleted).toEqual([]);
    expect(toolResults).toHaveLength(1);
    expect(toolResults[0]).toMatchObject({ name: "danger.delete", ok: false, metadata: { runtimeToolDenied: true } });
    expect(result.passed).toBe(false);
  });
});

describe("EvalRunner when a case's run throws", () => {
  it("records that case as failed with the error and still scores the other cases", async () => {
    let calls = 0;
    const flaky: ModelProvider = {
      id: "flaky-model",
      supports: ["text"],
      async generate(request: ModelRequest): Promise<ModelResponse> {
        calls += 1;
        if (calls === 2) {
          throw new Error("provider unavailable (503)");
        }
        const user = [...request.messages].reverse().find((message) => message.role === "user");
        return { content: `answer: ${String(user?.content ?? "")}` };
      }
    };
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(flaky), trace });
    const flakyAgent: AgentSpec = { id: "agent_flaky", name: "Flaky", instructions: "Answer.", model: "flaky-model", sandbox: { mode: "none" } };

    const result = await new EvalRunner({ runtime, agent: flakyAgent }).runSuite({
      id: "flaky",
      judges: [{ kind: "output.contains", params: { text: "answer" } }],
      cases: [
        { id: "one", input: "first" },
        { id: "two", input: "second" },
        { id: "three", input: "third" }
      ]
    });

    expect(result.caseResults.map((caseResult) => [caseResult.id, caseResult.passed])).toEqual([
      ["one", true],
      ["two", false],
      ["three", true]
    ]);
    const failed = result.caseResults[1]!;
    expect(failed.error).toBe("provider unavailable (503)");
    expect(failed.score).toBe(0);
    expect(failed.output.content).toBe("");
    expect(failed.output.toolResults).toEqual([]);
    expect(failed.judgeResults[0]).toMatchObject({
      passed: false,
      score: 0,
      reason: "run failed: provider unavailable (503)",
      metadata: { runFailed: true }
    });
    expect(result.caseResults[0]!.error).toBeUndefined();
    expect(result).toMatchObject({ passed: false, passedCases: 2, failedCases: 1 });
    expect(summarizeEvalSuiteResult(result).cases).toMatchObject([{ id: "one" }, { id: "two", error: "provider unavailable (503)" }, { id: "three" }]);

    const kinds = trace.events.map((event) => event.kind);
    expect(kinds.filter((kind) => kind === "eval.case.finished")).toHaveLength(3);
    expect(kinds).toContain("eval.suite.finished");
    const finished = trace.events.find((event) => event.kind === "eval.case.finished" && event.data.caseId === "two");
    expect(finished?.data).toMatchObject({ passed: false, score: 0, error: "provider unavailable (503)" });
  });

  it("still rejects, before any case runs, an agent the runtime would refuse", async () => {
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry(), trace });
    const unrouted: AgentSpec = { id: "agent_unrouted", name: "Unrouted", instructions: "Answer.", model: "local-llama", sandbox: { mode: "none" } };

    await expect(new EvalRunner({ runtime, agent: unrouted }).runSuite({
      id: "blocked",
      cases: [{ id: "one", input: "first" }]
    })).rejects.toThrow("Agent contract blocked:\n$.model: No provider is registered for model 'local-llama'. Register a provider matching the agent's model id: providers: [model] for createOmega/runAgent, or registry.register(model) on a ProviderRegistry for createAgentContract/OmegaRuntime. runAgent's providerFromModel is consulted only for vendor:model ids when no providers are given.");
    expect(trace.events.map((event) => event.kind)).not.toContain("eval.case.finished");
  });
});

describe("output.contains judge feedback includes expected text", () => {
  const sampleOutput: RunOutput = {
    id: "run_contains",
    agentId: "agent_contains",
    sessionId: "session_contains",
    content: "The deployment uses port 8080.",
    messages: [],
    toolResults: [],
    learningItems: [],
    memoriesWritten: [],
    traceId: "trace_contains"
  };

  it("includes missing expected text in reason and metadata so optimize/learning loops can learn", () => {
    const failed = evaluateJudge({ kind: "output.contains", params: { text: "42901" } }, sampleOutput, []);
    expect(failed.passed).toBe(false);
    expect(failed.reason).toContain("Output contained 0/1 expected text fragment(s).");
    expect(failed.reason).toContain('Missing expected text: "42901".');
    expect(failed.metadata).toMatchObject({ expected: ["42901"], matches: [], missing: ["42901"] });

    const partial = evaluateJudge({ kind: "output.contains", params: { all: ["8080", "TLS 1.3"] } }, sampleOutput, []);
    expect(partial.passed).toBe(false);
    expect(partial.reason).toContain('Missing expected text: "TLS 1.3".');
    expect(partial.reason).not.toContain('"8080"');

    const anyFailed = evaluateJudge({ kind: "output.contains", params: { any: ["alpha", "beta"] } }, sampleOutput, []);
    expect(anyFailed.passed).toBe(false);
    expect(anyFailed.reason).toContain('Expected any of: "alpha", "beta".');

    const anyPassed = evaluateJudge({ kind: "output.contains", params: { any: ["8080", "beta"] } }, sampleOutput, []);
    expect(anyPassed.passed).toBe(true);
    expect(anyPassed.reason).toContain('Matched expected text: "8080".');
    expect(anyPassed.reason).not.toContain("Missing");
  });
});
