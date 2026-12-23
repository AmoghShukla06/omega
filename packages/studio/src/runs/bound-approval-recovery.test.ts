import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createOmega,
  workflowApprovalRequest,
  workflowRunApprovalRequests,
  type AgentWorkflow,
  type JsonObject,
} from "@omega/core";
import type { StudioRunView } from "@omega/studio-protocol";
import { StudioClient } from "@omega/studio-protocol/client";
import { afterEach, expect, it } from "vitest";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { StudioWorkerExited } from "../worker/dev-control.js";
import { remoteProject, type StudioRemoteExecute } from "../worker/remote-project.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

// Two copies of one approval review the same input, and the worker dies after a bound decision on the first.
it.each(["before", "after"] as const)(
  "a Continue that recovers a bound decision %s it ran keeps the shared alias from the copy left",
  async (when) => {
    const fixtures = fileURLToPath(
      new URL("../../../../.omega/studio-bound-approval-recovery", import.meta.url),
    );
    await mkdir(fixtures, { recursive: true });
    const root = await mkdtemp(path.join(fixtures, "fixture-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const child: AgentWorkflow = {
      id: "copies",
      name: "Copies",
      edges: [],
      nodes: ["left", "right"].map((id) => ({
        id,
        kind: "approval",
        config: { approvalId: "release", inputFrom: "input" },
      })),
    };
    const flow: AgentWorkflow = {
      id: "review",
      name: "Review",
      edges: [],
      nodes: [
        { id: "review", kind: "workflow", config: { workflow: child as unknown as JsonObject } },
      ],
    };
    const app = createOmega({ autoTracing: false });
    let crash = true;
    const execute: StudioRemoteExecute = async (_generation, { from, options, input }) => {
      if (from === undefined) return app.runWorkflow(flow, input, options);
      if (!crash) return app.resumeWorkflow(flow, input, { ...options, ...from });
      crash = false;
      if (when === "after")
        expect((await app.resumeWorkflow(flow, input, { ...options, ...from })).status).toBe(
          "waiting",
        );
      else
        await options.onEvent?.({
          kind: "workflow.started",
          workflowId: flow.id,
          workflowRunId: "scripted-resume",
          traceId: "scripted-trace",
          timestamp: new Date().toISOString(),
        });
      throw new StudioWorkerExited(12345, null, "SIGKILL", "exit");
    };
    const project = remoteProject(
      {
        root,
        source: "manifest",
        name: "Review",
        secretValues: [],
        tracing: "off",
        entries: [
          {
            id: "review",
            kind: "workflow",
            label: "Review",
            source: { module: "review.ts", export: "review" },
            body: { workflow: flow, agents: [], tools: [], runnable: true },
          },
        ],
      },
      1,
      execute,
    );
    const devStore = await StudioDevStore.open({
      location: path.join(root, ".omega", "studio.sqlite"),
    });
    const server = await startStudioServer({ devStore, project });
    cleanups.push(async () => {
      await server.close();
      devStore.close();
    });
    const client = new StudioClient({ baseUrl: server.url, token: server.token });
    const waiting = await client.run({ entry: "review", input: "draft" });
    const record = async () => (await devStore.runs.get(waiting.id))!;
    const [left, right] = workflowRunApprovalRequests(await record());
    expect([left!.approvalId, right!.approvalId]).toEqual(["review/release", "review/release"]);
    await expect(
      client.resume(waiting.id, {
        checkpointId: left!.checkpointId,
        metadata: { workflowApprovals: { [left!.id]: true } },
      }),
    ).rejects.toMatchObject({ status: 503 });
    await expect.poll(async () => (await client.getRun(waiting.id)).status).toBe("interrupted");

    const continued = await client.send<StudioRunView>(
      "POST",
      `/studio/v1/runs/${waiting.id}/continue`,
      {},
    );
    expect(continued.status).toBe("waiting");
    const stored = await record();
    const pending = workflowRunApprovalRequests(stored);
    expect(pending).toHaveLength(1);
    expect(workflowApprovalRequest([stored], stored.id, "review/release")).toBeUndefined();
    await expect(
      client.resume(waiting.id, {
        checkpointId: pending[0]!.checkpointId,
        metadata: { workflowApprovals: { "review/release": true } },
      }),
    ).rejects.toMatchObject({ status: 409 });
    const done = await client.resume(waiting.id, {
      checkpointId: pending[0]!.checkpointId,
      metadata: { workflowApprovals: { [pending[0]!.id]: true } },
    });
    expect(done.status).toBe("succeeded");
  },
  20_000,
);
