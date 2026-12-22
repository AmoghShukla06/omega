import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  FileWorkflowRunStore,
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type AgentWorkflow,
  type ModelProvider,
} from "@omega/core";
import { expect, it } from "vitest";
import { chatCommand } from "../chat-command.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { savedWorkflowRunStorePath } from "./saved-workflow-lane.js";
import { userWorkflowsDir } from "./saved-workflows.js";
import type { ScheduledTask } from "./scheduler.js";
import { resolveScheduledTaskStorePath } from "./scheduler-store.js";

const workflow: AgentWorkflow = {
  id: "fixture-release",
  name: "Fixture release",
  entryNodeIds: ["review"],
  outputNodeId: "publish",
  nodes: [
    {
      id: "review",
      kind: "approval",
      config: { approvalId: "release", reason: "Review fixture notes?" },
    },
    { id: "publish", kind: "output", config: { input: "Launch-time fixture output" } },
  ],
  edges: [{ id: "review-publish", source: "review", target: "publish" }],
};

it("a scheduled /workflow-approve line leaves a parked workflow approval parked (line chat)", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "omega-schedule-parked-"));
  const home = path.join(root, "home");
  const env = { OMEGA_HOME: home, OMEGA_APPROVER: "fixture-approver" };
  const provider: ModelProvider = {
    id: "fixture-schedule",
    supports: ["text"],
    async generate() {
      return { content: "ok" };
    },
  };
  const output: string[] = [];
  const store = new FileWorkflowRunStore(savedWorkflowRunStorePath(root));
  const waitingRuns = async () => (await store.list()).filter((run) => run.status === "waiting");
  const dueAt = Date.now() + 2_500;
  async function* input() {
    yield "/fixture-release";
    const until = Date.now() + 10_000;
    while ((await waitingRuns()).length === 0 && Date.now() < until)
      await new Promise((r) => setTimeout(r, 50));
    // The next input boundary after dueAt drains the schedule.
    while (Date.now() < dueAt + 1_200) await new Promise((r) => setTimeout(r, 50));
    yield "/workflow-status";
    await new Promise((r) => setTimeout(r, 500));
    yield "/exit";
  }
  try {
    await mkdir(userWorkflowsDir(env), { recursive: true });
    await writeFile(
      path.join(userWorkflowsDir(env), "fixture-release.workflow.json"),
      JSON.stringify(workflow),
    );
    const file = resolveScheduledTaskStorePath(root);
    await mkdir(path.dirname(file), { recursive: true });
    const tasks: readonly ScheduledTask[] = [
      {
        id: "fixture-approve",
        prompt: "/workflow-approve bg-1",
        status: "pending",
        fireCount: 0,
        createdAt: 0,
        trigger: { kind: "once", at: dueAt },
      },
    ];
    await writeFile(file, JSON.stringify(tasks));
    // Scheduled tasks under .omega fire only in a trusted folder.
    recordDirectoryTrustDecision({
      workspaceRoot: root,
      decision: "trusted",
      sessionId: "scheduler-fixture",
      env: { ...process.env, ...env },
    });
    await chatCommand(["--model", provider.id, "--no-tui", "--no-society-auto"], {
      workspace: root,
      provider,
      env,
      color: false,
      isTty: false,
      stdin: input(),
      stdout: {
        write: (chunk: string) => {
          output.push(chunk);
          return true;
        },
      },
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
    });
    const runs = await store.list();
    expect(runs.length).toBe(1);
    expect(runs[0]).toMatchObject({ status: "waiting" });
    const text = output.join("");
    expect(text).toContain("/workflow-approve");
    expect(text).toContain(
      "Scheduled task skipped: a scheduled task runs prompt text only, so its slash command (/workflow-approve) did not run.",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 40_000);
