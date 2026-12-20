import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createOmega, type AgentSpec } from "@omega/core";
import { expect, it, vi } from "vitest";
import {
  createLaneFixture,
  readFixtureTool,
  ScriptedProvider,
} from "./lane-runtime-fixture.test-helper.js";
import {
  createSavedWorkflowDecisionRegistry,
  savedWorkflowLaneSpec,
} from "./saved-workflow-lane.js";
import type { SavedWorkflowDescriptor } from "./saved-workflows.js";
import { CHAT_LANE_WITHHELD_TOOL_NAMES, chatLaneTools } from "./tool-surface.js";

const foregroundOnly = ["schedule_task"];

it("keeps scheduling foreground-only while admitting bounded society delegation to lanes", () => {
  expect(CHAT_LANE_WITHHELD_TOOL_NAMES).toEqual(expect.arrayContaining(foregroundOnly));
  expect(CHAT_LANE_WITHHELD_TOOL_NAMES).not.toContain("delegate_to_society");
  expect(chatLaneTools([
    { name: "schedule_task" },
    { name: "delegate_to_society" },
  ])).toEqual([{ name: "delegate_to_society" }]);
});

it("withholds scheduling in the saved workflow before and after its approval pause", async () => {
  const workspaceRoot = await mkdtemp(path.join(tmpdir(), "omega-workflow-inventory-"));
  const offered: string[][] = [];
  const capture = () => (request: Parameters<ScriptedProvider["generate"]>[0]) => {
    offered.push(request.tools.map((tool) => tool.name));
    return { content: "Fixture notes." };
  };
  const provider = new ScriptedProvider([capture(), capture()]);
  const tools = [
    readFixtureTool(),
    { ...readFixtureTool(), name: "delegate_to_society" },
    ...foregroundOnly.map((name) => ({ ...readFixtureTool(), name })),
  ];
  const app = createOmega({ providers: [provider], tools });
  const agent: AgentSpec = {
    id: "omega-chat",
    name: "Omega Chat",
    instructions: "Report synthetic notes.",
    model: provider.id,
    tools: tools.map((tool) => tool.name),
  };
  const descriptor: SavedWorkflowDescriptor = {
    command: "/fixture",
    name: "fixture",
    summary: "Review fixture notes.",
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
        {
          id: "review",
          kind: "approval",
          config: { approvalId: "review", reason: "Review fixture notes." },
        },
        {
          id: "final",
          kind: "agent",
          config: { agentId: agent.id, input: "Finish fixture notes." },
        },
      ],
      edges: [
        { id: "draft-review", source: "draft", target: "review" },
        { id: "review-final", source: "review", target: "final" },
      ],
    },
  };
  const { runtime } = await createLaneFixture({ provider, tools, workspaceRoot });
  try {
    await writeFile(descriptor.path, JSON.stringify(descriptor.workflow));
    const decisions = createSavedWorkflowDecisionRegistry();
    const started = await runtime.startExternalLane(
      savedWorkflowLaneSpec(
        descriptor,
        "",
        {
          workspaceRoot,
          env: { OMEGA_APPROVER: "fixture-approver", OMEGA_HOME: workspaceRoot },
          io: {},
          json: false,
          getRuntime: () => app.runtime,
          getAgentSpec: () => agent,
          getTools: () => tools,
          getSessionId: () => "fixture-session",
          projectId: "fixture-project",
          backgroundRuntime: runtime,
        },
        decisions,
      ),
    );
    expect(started).toEqual({ ok: true, id: "bg-1" });
    await vi.waitFor(() => expect(decisions.parked("bg-1")).toBe(true));
    expect(offered).toHaveLength(1);
    expect.soft(offered[0], "initial workflow agent inventory").toEqual(["read_fixture", "delegate_to_society"]);

    expect(
      await decisions.resolve("bg-1", {
        kind: "approval",
        approved: true,
        reason: "Reviewed fixture notes.",
      }),
    ).toEqual(expect.objectContaining({ ok: true }));
    await runtime.tasks[0]!.promise;
    expect(runtime.tasks[0]).toMatchObject({ status: "done", workflowRun: { phase: "succeeded" } });
    expect(offered).toHaveLength(2);
    expect.soft(offered[1], "resumed workflow agent inventory").toEqual(["read_fixture", "delegate_to_society"]);
  } finally {
    await runtime.shutdown();
    await rm(workspaceRoot, { recursive: true, force: true });
  }
});
