import { describe, expect, it, vi } from "vitest";
import {
  createOmega,
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type AgentSpec,
  type ModelProvider,
} from "@omega/core";
import { createChatBackgroundRuntime } from "./background-runtime.js";
import {
  CHAT_BACKGROUND_WORKFLOW_RUN_PROTOCOL,
  type ChatBackgroundWorkflowRunRef,
} from "./background-workflow-ref.js";
import { browserOriginPolicyFromConfig } from "./browser-origin-policy.js";

// The run store a reply-wait lane points at: `omega workflow resume` (another process) moves the run on.
const runs = vi.hoisted(() => new Map<string, { readonly status: string }>());
vi.mock("../run-stores.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../run-stores.js")>()),
  workflowRunStoreFromPath: async () => ({ get: async (id: string) => runs.get(id) }),
}));

async function runtimeWithWaitingLanes(runIds: readonly string[]) {
  const provider: ModelProvider = {
    id: "fixture",
    supports: ["text"],
    generate: async () => ({ content: "ok" }),
  };
  const memory = new InMemoryMemoryStore();
  const app = createOmega({ providers: [provider], memory });
  const sessionStore = new InMemoryDurableRunStore();
  const agent: AgentSpec = {
    id: "omega-chat",
    name: "Omega Chat",
    instructions: "fixture",
    model: provider.id,
    tools: [],
  };
  const sessionRecord = await sessionStore.create({
    agent,
    input: { input: "", sessionId: "waiting-session", workspaceId: "waiting-project" },
    metadata: { chatSessionId: "waiting-session", projectId: "waiting-project" },
  });
  const runtime = await createChatBackgroundRuntime({
    browserOriginPolicy: browserOriginPolicyFromConfig({}),
    app,
    provider,
    memory,
    tools: [],
    io: {},
    isTty: false,
    json: true,
    sessionStore,
    sessionRecord,
    sessionId: "waiting-session",
    projectId: "waiting-project",
    workspaceRoot: process.cwd(),
    getAgentSpec: () => agent,
    getHistory: () => [],
    approvedCommandPrefixes: () => [],
    sleep: async () => {},
    subagents: [],
  });
  for (const runId of runIds) {
    runs.set(runId, { status: "waiting" });
    const ref: ChatBackgroundWorkflowRunRef = {
      protocol: CHAT_BACKGROUND_WORKFLOW_RUN_PROTOCOL,
      command: "/fixture-reply",
      workflowId: "fixture-reply",
      workflowPath: ".omega/workflows/fixture-reply.json",
      scope: "workspace",
      storePath: "/fixture/.omega/workflow-runs.json",
      runId,
      phase: "waiting",
    };
    await expect(
      runtime.startExternalLane({
        target: "workflow",
        task: "/fixture-reply",
        workflowRun: ref,
        run: async () => ({ status: "waiting", result: "waiting for a reply", workflowRun: ref }),
      }),
    ).resolves.toMatchObject({ ok: true });
  }
  await Promise.allSettled(runtime.tasks.map((task) => task.promise));
  return runtime;
}

describe("saved-workflow lanes waiting for a reply", () => {
  it("settles a waiting lane once its run is answered elsewhere", async () => {
    const runtime = await runtimeWithWaitingLanes([
      "run-answered",
      "run-failed",
      "run-still-waiting",
    ]);
    expect(runtime.tasks.map((task) => task.status)).toEqual(["waiting", "waiting", "waiting"]);

    runs.set("run-answered", { status: "succeeded" });
    runs.set("run-failed", { status: "failed" });
    await runtime.waitForRunningBackgroundTasks(10);

    expect(runtime.tasks.map((task) => [task.status, task.workflowRun?.phase])).toEqual([
      ["done", "succeeded"],
      ["failed", "failed"],
      ["waiting", "waiting"],
    ]);
    expect(runtime.tasks[0]?.result).toBe("Workflow run run-answered finished after its reply.");
  });

  it("includes waiting lanes in /cancel-task all", async () => {
    const runtime = await runtimeWithWaitingLanes(["run-cancel-all"]);
    await runtime.cancelBackgroundTask("all", true);
    expect(runtime.tasks[0]?.status).toBe("cancelled");
  });
});
