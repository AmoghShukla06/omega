import { describe, expect, it } from "vitest";
import {
  assertWorkflowEvalSuite,
  evaluateWorkflowJudge,
  parseWorkflowEvalSuite,
  type AgentWorkflow,
  type AgentWorkflowRunOutput,
  type WorkflowEvalJudgeKind,
} from "./workflow-evals.js";

const WORKFLOW: AgentWorkflow = {
  id: "wf-judge-params",
  name: "Judge Params Workflow",
  entryNodeIds: ["input"],
  outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "final", kind: "output" },
  ],
  edges: [{ id: "e1", source: "input", target: "final" }],
};

const RUN_OUTPUT: AgentWorkflowRunOutput = {
  id: "wf-run-1",
  workflowId: WORKFLOW.id,
  traceId: "trace-1",
  status: "succeeded",
  startedAt: "2026-12-01T00:00:00.000Z",
  endedAt: "2026-12-01T00:00:00.250Z",
  supersteps: 2,
  input: { request: "hello" },
  output: "done",
  steps: [
    {
      nodeId: "input",
      kind: "input",
      status: "succeeded",
      superstep: 0,
      startedAt: "2026-12-01T00:00:00.000Z",
      endedAt: "2026-12-01T00:00:00.050Z",
      input: { request: "hello" },
      output: { request: "hello" },
    },
    {
      nodeId: "final",
      kind: "output",
      status: "succeeded",
      superstep: 1,
      startedAt: "2026-12-01T00:00:00.050Z",
      endedAt: "2026-12-01T00:00:00.250Z",
      input: { request: "hello" },
      output: "done",
    },
  ],
  checkpoints: [],
};

const MAX_JUDGE_KINDS: readonly WorkflowEvalJudgeKind[] = [
  "workflow.agent.max_calls_per_agent",
  "workflow.tool.max_calls_per_tool",
  "workflow.max_supersteps",
  "workflow.max_agent_runs",
  "workflow.max_duration_ms",
];

describe("workflow eval judge param schema", () => {
  it("rejects { ms: 60000 } on workflow.max_duration_ms during suite parsing and direct evaluation", () => {
    const suite = {
      id: "bad-duration-suite",
      cases: [{ id: "c1", input: { request: "hi" } }],
      judges: [{ kind: "workflow.max_duration_ms", params: { ms: 60_000 } }],
    };

    expect(() => parseWorkflowEvalSuite(suite)).toThrowError(/"ms".*takes max/u);
    expect(() =>
      evaluateWorkflowJudge(
        { kind: "workflow.max_duration_ms", params: { ms: 60_000 } },
        WORKFLOW,
        RUN_OUTPUT,
        [],
      ),
    ).toThrowError(/"ms".*takes max/u);
  });

  it("rejects unknown and mistyped params for every max_* workflow judge", () => {
    for (const kind of MAX_JUDGE_KINDS) {
      expect(() =>
        assertWorkflowEvalSuite({
          id: `suite-${kind}`,
          cases: [{ id: "c1", input: "go", judges: [{ kind, params: { limit: 5 } }] }],
        }),
      ).toThrowError(/"limit".*takes/u);

      expect(() =>
        evaluateWorkflowJudge(
          { kind, params: { max: "5" as unknown as number } },
          WORKFLOW,
          RUN_OUTPUT,
          [],
        ),
      ).toThrowError(/finite number >= 0/u);

      expect(() =>
        evaluateWorkflowJudge({ kind, params: { max: -1 } }, WORKFLOW, RUN_OUTPUT, []),
      ).toThrowError(/finite number >= 0/u);

      expect(() =>
        evaluateWorkflowJudge({ kind, params: { max: Number.NaN } }, WORKFLOW, RUN_OUTPUT, []),
      ).toThrowError(/finite number >= 0/u);
    }

    expect(() =>
      evaluateWorkflowJudge(
        {
          kind: "workflow.agent.max_calls_per_agent",
          params: { max: 2, agents: 123 as unknown as string[] },
        },
        WORKFLOW,
        RUN_OUTPUT,
        [],
      ),
    ).toThrowError(/string or an array of strings/u);

    expect(() =>
      evaluateWorkflowJudge(
        {
          kind: "workflow.tool.max_calls_per_tool",
          params: { max: 2, tools: [1 as unknown as string] },
        },
        WORKFLOW,
        RUN_OUTPUT,
        [],
      ),
    ).toThrowError(/string or an array of strings/u);
  });

  it("accepts valid schema params and optional description note", () => {
    const suite = parseWorkflowEvalSuite({
      id: "valid-max-suite",
      cases: [{ id: "c1", input: { request: "hi" } }],
      judges: [
        { kind: "workflow.max_duration_ms", params: { max: 60_000, description: "under 1m" } },
        { kind: "workflow.max_supersteps", params: { max: 5 } },
        { kind: "workflow.max_agent_runs", params: { max: 2 } },
        { kind: "workflow.agent.max_calls_per_agent", params: { max: 2, agents: ["analyst"] } },
        { kind: "workflow.tool.max_calls_per_tool", params: { max: 3, tools: ["search_docs"] } },
      ],
    });
    expect(suite.judges).toHaveLength(5);

    const result = evaluateWorkflowJudge(
      { kind: "workflow.max_duration_ms", params: { max: 60_000 } },
      WORKFLOW,
      RUN_OUTPUT,
      [],
    );
    expect(result.passed).toBe(true);
    expect(result.score).toBe(1);
    expect(result.metadata).toMatchObject({ max: 60_000 });
  });
});
