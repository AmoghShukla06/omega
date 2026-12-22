import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createOmega, type AgentSpec, type ToolDefinition } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createChatAutonomyTools } from "./chat-autonomy-tools.js";
import {
  createCooperativeDelegateSocietyTool,
  createDelegateSocietyWiring,
} from "./delegate-society-wiring.js";
import {
  CODER,
  createLaneFixture,
  readFixtureTool,
  ScriptedProvider,
  settle,
} from "./lane-runtime-fixture.test-helper.js";
import { runAsBackgroundLane } from "./reduced-run-stop.js";
import {
  createSavedWorkflowDecisionRegistry,
  savedWorkflowLaneSpec,
} from "./saved-workflow-lane.js";
import type { SavedWorkflowDescriptor } from "./saved-workflows.js";
import { createScheduleTaskTool } from "./schedule-tool.js";

const foregroundOnly = [
  "start_background_task",
  "continue_background_task",
  "dispatch_task_tree",
  "run_task_tree",
  "drive_task_tree",
  "continue_task_tree",
  "advance_task_tree",
  "run_task_tree_direct",
  "run_task_tree_elastic",
  "run_task_tree_society",
  "request_background_merge",
  "schedule_task",
  "delegate_to_society",
];
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function workspace(isGit: boolean): string {
  const root = mkdtempSync(path.join(tmpdir(), "omega-h1-tool-scope-"));
  dirs.push(root);
  if (isGit) {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
    git("init", "-q");
    writeFileSync(path.join(root, "fixture.txt"), "fixture\n");
    git("add", "fixture.txt");
    git(
      "-c",
      "user.name=Omega Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-qm",
      "fixture",
    );
  }
  return root;
}

function inventoryFixture() {
  const surfaces: string[][] = [];
  const capture = new ScriptedProvider(
    Array.from({ length: 2 }, () => (request) => {
      surfaces.push(request.tools.map((tool) => tool.name));
      return { content: "fixture answer" };
    }),
  );
  return {
    provider: capture,
    surfaces,
    tools: [
      ...createChatAutonomyTools({ provider: capture }).tools,
      createScheduleTaskTool(() => {
        throw new Error("Unexpected schedule request.");
      }),
      createCooperativeDelegateSocietyTool({ provider: capture }),
      readFixtureTool(),
    ],
  };
}

function expectLaneTools(surfaces: readonly string[][], count = 1): void {
  expect(surfaces).toHaveLength(count);
  for (const names of surfaces) {
    expect(names).toContain("read_fixture");
    expect(names.filter((name) => foregroundOnly.includes(name))).toEqual([]);
  }
}

describe("foreground control tools across chat lanes", () => {
  it("drops control tools from an isolated agent lane", async () => {
    const { provider, surfaces, tools } = inventoryFixture();
    const { runtime } = await createLaneFixture({
      provider,
      tools,
      workspaceRoot: workspace(true),
      subagents: [CODER],
    });
    const started = await runtime.startBackgroundTaskFromTool({
      agentId: CODER.id,
      task: "Inspect the fixture.",
    });
    expect(started).toMatchObject({ ok: true, worktree: { path: expect.any(String) } });
    await settle(runtime);
    expect(runtime.tasks[0]?.status).toBe("done");
    expect(surfaces[0]).toContain("inspect_background_tasks");
    expectLaneTools(surfaces);
  });

  it("drops control names from artifact-only lanes regardless of read-only tool hints", async () => {
    const { provider, surfaces } = inventoryFixture();
    // The production controls already advertise writes. Inert local stand-ins isolate the lane policy
    // from artifact-only read-only filtering and prove the name restriction is independent of hints.
    const tools: ToolDefinition[] = [
      readFixtureTool(),
      ...foregroundOnly.map((name) => ({ ...readFixtureTool(), name })),
    ];
    const { runtime } = await createLaneFixture({
      provider,
      tools,
      workspaceRoot: workspace(false),
      subagents: [CODER],
    });
    const started = await runtime.startBackgroundTaskFromTool({
      agentId: CODER.id,
      task: "Inspect the fixture.",
    });
    expect(started).toMatchObject({ ok: true, scope: "read-only", artifactOnly: true });
    await settle(runtime);
    expect(runtime.tasks[0]?.status).toBe("done");
    expectLaneTools(surfaces);
  });

  it.each(["explicit", "implicit"] as const)(
    "drops controls from initial and resumed saved-workflow agent steps (%s tools)",
    async (selection) => {
      const { provider, surfaces, tools } = inventoryFixture();
      const root = workspace(false);
      const app = createOmega({ providers: [provider], tools });
      const agent: AgentSpec = {
        id: "omega-chat",
        name: "Omega Chat",
        instructions: "Fixture steps.",
        model: provider.id,
        ...(selection === "explicit" ? { tools: tools.map((tool) => tool.name) } : {}),
      };
      const { runtime } = await createLaneFixture({ provider, tools, workspaceRoot: root });
      const descriptor: SavedWorkflowDescriptor = {
        command: "/fixture",
        name: "fixture",
        summary: "Fixture workflow.",
        scope: "user",
        path: path.join(root, "fixture.workflow.json"),
        workflow: {
          id: "fixture",
          name: "Fixture",
          entryNodeIds: ["draft"],
          outputNodeId: "final",
          nodes: [
            { id: "draft", kind: "agent", config: { agentId: agent.id, input: "Draft notes." } },
            {
              id: "review",
              kind: "approval",
              config: { approvalId: "review", reason: "Review notes." },
            },
            { id: "final", kind: "agent", config: { agentId: agent.id, input: "Finish notes." } },
          ],
          edges: [
            { id: "draft-review", source: "draft", target: "review" },
            { id: "review-final", source: "review", target: "final" },
          ],
        },
      };
      writeFileSync(descriptor.path, JSON.stringify(descriptor.workflow));
      const decisions = createSavedWorkflowDecisionRegistry();
      const started = await runtime.startExternalLane(
        savedWorkflowLaneSpec(
          descriptor,
          "",
          {
            workspaceRoot: root,
            env: { OMEGA_APPROVER: "fixture-approver", OMEGA_HOME: root },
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
      const decision: unknown = await decisions.resolve("bg-1", {
        kind: "approval",
        approved: true,
        reason: "Approved fixture.",
      });
      expect(
        decision === true ||
          (typeof decision === "object" &&
            decision !== null &&
            "ok" in decision &&
            decision.ok === true),
      ).toBe(true);
      await settle(runtime);
      expect(runtime.tasks[0]).toMatchObject({
        status: "done",
        workflowRun: { phase: "succeeded" },
      });
      expectLaneTools(surfaces, 2);
    },
  );

  it("refuses direct scheduling calls made from lane context without contacting the scheduler", async () => {
    const schedule = vi.fn(() => {
      throw new Error("Unexpected schedule request.");
    });
    const tool = createScheduleTaskTool(schedule);
    const context = {} as Parameters<typeof tool.execute>[1];
    const result = await runAsBackgroundLane(() =>
      tool.execute({ when: "in 5m", prompt: "Read the fixture." }, context),
    );
    expect(result).toMatchObject({ ok: false, reason: "inside_background_lane" });
    expect(schedule).not.toHaveBeenCalled();
  });

  it("refuses direct delegation calls made from lane context before consulting foreground wiring", async () => {
    const provider = new ScriptedProvider([]);
    const wiring = createDelegateSocietyWiring();
    const getSink = vi.spyOn(wiring, "societyTreeSink");
    const tool = createCooperativeDelegateSocietyTool({ provider, wiring });
    const context = {} as Parameters<typeof tool.execute>[1];
    const result = await runAsBackgroundLane(() =>
      tool.execute({ task: "Compare the two fixture documents and write a summary." }, context),
    );
    expect(result).toMatchObject({ ok: false, reason: "inside_background_lane" });
    expect(getSink).not.toHaveBeenCalled();
    expect(provider.requests).toEqual([]);
  });

  it("keeps the control tools available to foreground chat", async () => {
    const { provider, surfaces, tools } = inventoryFixture();
    const app = createOmega({ providers: [provider], tools });
    await app.runtime.run(
      {
        id: "omega-chat",
        name: "Omega Chat",
        instructions: "Fixture turn.",
        model: provider.id,
        tools: tools.map((tool) => tool.name),
      },
      { input: "Inspect the fixture." },
    );
    expect(surfaces).toHaveLength(1);
    expect(surfaces[0]).toEqual(expect.arrayContaining(foregroundOnly));
  });
});
