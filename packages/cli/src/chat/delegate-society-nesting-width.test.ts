/**
 * Chat's `delegate_to_society` with nesting (`nestingDepth`, set by a society depth above the default): members of a
 * delegated society delegate in turn, and the whole tree of delegations works on one width, the chat's delegate
 * width, instead of that width per society. Without nesting, members are not offered the tool, as before.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createMockDecompositionProvider,
  createRecordedWorkerProvider,
  DELEGATE_SOCIETY_TOOL_NAME,
  type AgentSpec,
  type RunOutput,
  type ToolDefinition,
  type ToolExecutionContext,
} from "@omega/core";
import { createMockEmergenceProvider } from "@omega/core/testing";
import type { ToolCapableMemberRuntime } from "../society/tool-member-runner.js";
import {
  createCooperativeDelegateSocietyTool,
  createDelegateSocietyWiring,
} from "./delegate-society-wiring.js";

const CTX = {} as unknown as ToolExecutionContext;
const TASK = "build auth module";
const WIDTH = "2";
const BASE_AGENT: AgentSpec = {
  id: "omega-chat",
  name: "Omega Chat",
  instructions: "base",
  model: "fixture",
  tools: [],
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let savedWidth: string | undefined;
beforeEach(() => {
  savedWidth = process.env["OMEGA_SOCIETY_FAN_OUT_CONCURRENCY"];
  process.env["OMEGA_SOCIETY_FAN_OUT_CONCURRENCY"] = WIDTH;
});
afterEach(() => {
  if (savedWidth === undefined) delete process.env["OMEGA_SOCIETY_FAN_OUT_CONCURRENCY"];
  else process.env["OMEGA_SOCIETY_FAN_OUT_CONCURRENCY"] = savedWidth;
});

async function delegate(nestingDepth: number | undefined) {
  let now = 0;
  let peak = 0;
  let started = 0;
  const wiring = createDelegateSocietyWiring();
  let tool!: ToolDefinition;
  // A member works, then delegates when it was offered the tool, as a model would.
  const runtime: ToolCapableMemberRuntime = {
    async run(agent, input): Promise<RunOutput> {
      now += 1;
      started += 1;
      peak = Math.max(peak, now);
      try {
        await sleep(5);
      } finally {
        now -= 1;
      }
      if (agent.tools?.includes(DELEGATE_SOCIETY_TOOL_NAME))
        await tool.execute({ task: TASK }, CTX);
      return {
        id: `run-${started}`,
        agentId: agent.id,
        sessionId: input.sessionId ?? "s",
        content: "build auth module: done",
        messages: [],
        toolResults: [],
        learningItems: [],
        memoriesWritten: [],
        traceId: `trace-${started}`,
      };
    },
  };
  wiring.attachMemberBinding({
    runtime,
    baseAgent: BASE_AGENT,
    tools: [],
    sessionId: "nesting",
    workspaceId: "workspace",
    ...(nestingDepth !== undefined ? { nestingDepth } : {}),
  });
  tool = createCooperativeDelegateSocietyTool({
    provider: createRecordedWorkerProvider([]),
    emergenceProvider: createMockEmergenceProvider(),
    decompositionProvider: createMockDecompositionProvider(
      [1, 2].map((i) => ({
        id: `part-${i}`,
        objective: `build auth module part ${i}`,
        role: "implementer",
        dependsOn: [],
        successCriterion: "done",
      })),
    ),
    wiring,
  });
  await tool.execute({ task: TASK }, CTX);
  return { peak, started };
}

describe("chat delegation with nesting", () => {
  it("members delegate three levels deep, and every level shares the chat's width (summed peak 2)", async () => {
    const run = await delegate(3);
    expect(run.started).toBeGreaterThan(2 + 4); // the delegated societies' members ran too
    expect(run.peak).toBe(Number(WIDTH));
  }, 60_000);

  it("without nesting, members are not offered the tool and the society runs as before", async () => {
    const run = await delegate(undefined);
    expect(run.started).toBe(2);
    expect(run.peak).toBe(2);
  }, 60_000);
});
