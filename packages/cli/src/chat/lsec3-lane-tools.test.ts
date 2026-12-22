import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  createOmega,
  InMemoryForgedToolStore,
  RuntimeToolForge,
  ToolHealthLedger,
  type AgentSpec,
  type ToolDefinition,
} from "@omega/core";
import { expect, it } from "vitest";
import {
  createLaneFixture,
  readFixtureTool,
  ScriptedProvider,
  type ScriptStep,
} from "./lane-runtime-fixture.test-helper.js";
import {
  createSavedWorkflowDecisionRegistry,
  savedWorkflowLaneSpec,
} from "./saved-workflow-lane.js";
import type { SavedWorkflowDescriptor } from "./saved-workflows.js";
import { CHAT_LANE_WITHHELD_TOOL_NAMES } from "./tool-surface.js";

const forgeOnly = ["forge_tool", "improve_tool"];
const fixtureTool = (name: string): ToolDefinition => ({ ...readFixtureTool(), name });

async function observeLaneTools(options: {
  readonly park: boolean;
  readonly enableForge?: boolean;
  readonly addDuringFirstStep?: readonly ToolDefinition[];
}): Promise<readonly string[][]> {
  const workspaceRoot = await mkdtemp(path.join(tmpdir(), "omega-lane-tool-inventory-"));
  const seen: string[][] = [];
  const capture: ScriptStep = (request) => {
    seen.push(request.tools.map((tool) => tool.name));
    return { content: "Fixture notes." };
  };
  const provider = new ScriptedProvider([
    (request) => {
      for (const tool of options.addDuringFirstStep ?? []) app.runtime.tools.register(tool);
      return capture(request);
    },
    capture,
  ]);
  const tools = [readFixtureTool()];
  const forge = options.enableForge
    ? new RuntimeToolForge({
        codegen: {
          generate() {
            throw new Error("An inventory test does not generate tool code.");
          },
        },
        health: new ToolHealthLedger(),
        store: new InMemoryForgedToolStore(),
        selfHeal: true,
      })
    : undefined;
  const app = createOmega({
    providers: [provider],
    tools,
    ...(forge === undefined ? {} : { toolForgeEngine: forge }),
  });
  const agent: AgentSpec = {
    id: "omega-chat",
    name: "Omega Chat",
    instructions: "Report fixture notes.",
    model: provider.id,
  };
  const workflow: SavedWorkflowDescriptor = {
    command: "/fixture",
    name: "fixture",
    summary: "Report fixture notes.",
    scope: "user",
    path: path.join(workspaceRoot, "fixture.workflow.json"),
    workflow: {
      id: "fixture",
      name: "Fixture",
      entryNodeIds: ["draft"],
      outputNodeId: "final",
      nodes: [
        {
          id: "draft",
          kind: "agent",
          config: { agentId: agent.id, input: "Draft fixture notes." },
        },
        ...(options.park
          ? [
              {
                id: "review",
                kind: "approval" as const,
                config: { approvalId: "review", reason: "Review the notes." },
              },
            ]
          : []),
        {
          id: "final",
          kind: "agent",
          config: { agentId: agent.id, input: "Finish fixture notes." },
        },
      ],
      edges: options.park
        ? [
            { id: "draft-review", source: "draft", target: "review" },
            { id: "review-final", source: "review", target: "final" },
          ]
        : [{ id: "draft-final", source: "draft", target: "final" }],
    },
  };
  const { runtime } = await createLaneFixture({ provider, tools, workspaceRoot });
  try {
    if (forge !== undefined)
      expect(app.runtime.tools.list().map((tool) => tool.name)).toEqual(
        expect.arrayContaining(forgeOnly),
      );
    await writeFile(workflow.path, JSON.stringify(workflow.workflow));
    const decisions = createSavedWorkflowDecisionRegistry();
    const started = await runtime.startExternalLane(
      savedWorkflowLaneSpec(
        workflow,
        "",
        {
          workspaceRoot,
          env: { OMEGA_HOME: workspaceRoot, OMEGA_APPROVER: "fixture-approver" },
          io: {},
          json: false,
          getRuntime: () => app.runtime,
          getAgentSpec: () => agent,
          getTools: () => app.runtime.tools.list(),
          getSessionId: () => "fixture-session",
          projectId: "fixture-project",
          backgroundRuntime: runtime,
        },
        decisions,
      ),
    );
    expect(started).toEqual({ ok: true, id: "bg-1" });
    if (options.park) {
      await expect.poll(() => decisions.parked("bg-1")).toBe(true);
      expect(seen).toHaveLength(1);
      expect(
        await decisions.resolve("bg-1", {
          kind: "approval",
          approved: true,
          reason: "Reviewed the notes.",
        }),
      ).toMatchObject({ ok: true });
    }
    await runtime.tasks[0]!.promise;
    expect(runtime.tasks[0]).toMatchObject({ status: "done", workflowRun: { phase: "succeeded" } });
    return seen;
  } finally {
    await runtime.shutdown();
    await rm(workspaceRoot, { recursive: true, force: true });
  }
}

it("classifies both forge meta-tools as foreground-only", () => {
  expect(CHAT_LANE_WITHHELD_TOOL_NAMES).toEqual(expect.arrayContaining(forgeOnly));
});

it("withholds registered forge schemas from a saved workflow at start and resume", async () => {
  expect(await observeLaneTools({ park: true, enableForge: true })).toEqual([
    ["read_fixture"],
    ["read_fixture"],
  ]);
});

it("withholds a newly registered foreground-only schema from the second step without resume", async () => {
  const seen = await observeLaneTools({
    park: false,
    addDuringFirstStep: [fixtureTool("schedule_task"), fixtureTool("other_reader")],
  });
  expect(seen).toEqual([["read_fixture"], ["read_fixture", "other_reader"]]);
});
