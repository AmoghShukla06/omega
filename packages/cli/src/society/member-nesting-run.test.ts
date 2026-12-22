/**
 * A member that nests, for real: the tool-capable member runner offers a host-built `delegate_to_society` (core's
 * tool) when the run's depth allows it, the member's runtime calls it, and the society it starts takes its turns from
 * the run's member limit. Summed over the outer members and the delegated societies' members, at most the width
 * work at once, and a width of 1 finishes (the member gives its turn back while its society runs).
 */
import { describe, expect, it } from "vitest";
import {
  createDelegateSocietyTool,
  createMockDecompositionProvider,
  createSocietyRunLimiter,
  runSocietyTree,
  type AgentSpec,
  type ModelProvider,
  type RunInput,
  type RunOutput,
  type ToolDefinition,
  type ToolExecutionContext,
} from "@omega/core";
import { createMockEmergenceProvider } from "@omega/core/testing";
import {
  createToolCapableSocietyMemberRunner,
  type ToolCapableMemberRuntime,
} from "./tool-member-runner.js";

const baseAgent: AgentSpec = {
  id: "omega-chat",
  name: "Omega Chat",
  instructions: "base",
  model: "fixture",
  tools: [],
};
const candidates = [
  { id: "researcher", name: "researcher", capabilities: "research explore" },
  { id: "implementer", name: "implementer", capabilities: "implement build" },
];
const plan = () =>
  createMockDecompositionProvider(
    [1, 2, 3].map((i) => ({
      id: `part-${i}`,
      objective: `Part ${i}`,
      role: "explore",
      dependsOn: [],
      successCriterion: "done",
    })),
  );
const noModel: ModelProvider = {
  id: "no-model",
  supports: ["text"],
  generate: async () => ({ content: "done" }),
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function gauge() {
  let now = 0;
  let peak = 0;
  let started = 0;
  return {
    async work() {
      now += 1;
      started += 1;
      peak = Math.max(peak, now);
      try {
        await sleep(3);
      } finally {
        now -= 1;
      }
    },
    get peak() {
      return peak;
    },
    get started() {
      return started;
    },
  };
}

async function run(width: number) {
  const meter = gauge();
  const delegate: ToolDefinition = createDelegateSocietyTool({
    workerProvider: noModel,
    emergenceProvider: createMockEmergenceProvider(),
    decompositionProvider: plan(),
    maxConcurrentSubtasks: 8,
    fanOutAdmission: false,
    workerExecutor: async () => {
      await meter.work();
      return "checked";
    },
  });
  // The member's runtime: it works, then calls every tool it was offered that starts a society, as a model would.
  const runtime: ToolCapableMemberRuntime = {
    async run(agent: AgentSpec, input: RunInput): Promise<RunOutput> {
      await meter.work();
      if (agent.tools?.includes(delegate.name))
        await delegate.execute({ task: "check every part" }, {} as unknown as ToolExecutionContext);
      return {
        id: "r",
        agentId: agent.id,
        sessionId: input.sessionId ?? "s",
        content: "done",
        messages: [],
        toolResults: [],
        learningItems: [],
        memoriesWritten: [],
        traceId: "t",
      };
    },
  };
  const runner = createToolCapableSocietyMemberRunner({
    runtime,
    baseAgent,
    tools: [],
    sessionId: "s",
    workspaceId: "w",
    nesting: { tools: [delegate], depth: 2 },
  });
  await runSocietyTree(
    {
      goal: "check the packages",
      successCriteria: ["done"],
      budget: { steps: 20, depthRemaining: 2 },
      authorityScope: ["inspect"],
    },
    candidates,
    {},
    {
      runtimeOptions: {
        maxConcurrentSubtasks: width,
        runLimiter: createSocietyRunLimiter(width), // the width set on purpose: one limit for the whole run
        emergenceProvider: createMockEmergenceProvider(),
        decompositionProvider: plan(),
        workerExecutor: runner,
      },
    },
  );
  return meter;
}

describe("a member that starts a society through its runner", () => {
  for (const width of [1, 4]) {
    it(`width ${width}: the delegated societies' members share the run's limit (summed peak ${width})`, async () => {
      const meter = await run(width);
      expect(meter.started).toBeGreaterThan(3 + 3); // the outer members and their delegated societies' members ran
      expect(meter.peak).toBe(width);
    }, 60_000);
  }
});
