import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { FileDurableRunStore, type AgentSpec, type RunOutput } from "@omega/core";
import { createDurableRunInspectionTool } from "./durable-run-inspection-tool.js";

const agent: AgentSpec = { id: "desk", name: "Desk", instructions: "Answer.", model: "echo" };

function output(content: string): RunOutput {
  return {
    id: "output-1",
    agentId: agent.id,
    sessionId: "session-1",
    traceId: "trace-1",
    content,
    messages: [],
    toolResults: [],
    learningItems: [],
    memoriesWritten: [],
  };
}

describe("inspect_durable_runs", () => {
  it("lets the active chat find a worker result and inspect it by id", async () => {
    const workspaceRoot = await mkdtemp(path.join(tmpdir(), "omega-durable-run-inspection-"));
    try {
      const store = new FileDurableRunStore(path.join(workspaceRoot, ".omega", "runs.json"));
      const finished = await store.create({
        agent,
        input: { input: "finish the report" },
        status: "queued",
      });
      await store.update(finished.id, {
        status: "succeeded",
        endedAt: "2026-12-21T00:00:02.000Z",
        output: output("The report is ready."),
      });
      await store.create({ agent, input: { input: "still waiting" }, status: "queued" });

      const tool = createDurableRunInspectionTool({ workspaceRoot });
      const listed = await tool.execute({ status: "succeeded" }, {} as never);
      expect(listed).toMatchObject({
        ok: true,
        mode: "list",
        count: 1,
        runs: [{ id: finished.id, status: "succeeded", output: "The report is ready." }],
      });

      const detail = await tool.execute({ id: finished.id }, {} as never);
      expect(detail).toMatchObject({
        ok: true,
        mode: "detail",
        run: { id: finished.id, status: "succeeded", output: "The report is ready." },
      });
    } finally {
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("returns a read-only not-found receipt instead of touching the store", async () => {
    const workspaceRoot = await mkdtemp(path.join(tmpdir(), "omega-durable-run-inspection-"));
    try {
      const tool = createDurableRunInspectionTool({ workspaceRoot });
      await expect(tool.execute({ id: "run_missing" }, {} as never)).resolves.toMatchObject({
        ok: false,
        readOnly: true,
        mode: "detail",
        reason: "not_found",
      });
    } finally {
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });
});
