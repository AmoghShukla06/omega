import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createOmega, type AgentSpec, type AgentWorkflow, type JsonObject, type WorkflowStreamEvent } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import type { StudioRunView } from "@omega/studio-protocol";
import { StudioClient } from "@omega/studio-protocol/client";
import { afterEach, expect, it } from "vitest";
import { dropPostgresStudioRunStoreSchema } from "./runs/postgres-run-store.js";
import { openStudioRunStoreUrl } from "./runs/run-store-url.js";
import { startStudioServer } from "./server.js";
import { StudioDevStore } from "./store/dev-store.js";
import { StudioWorkerExited } from "./worker/dev-control.js";
import { remoteProject, type StudioRemoteExecute } from "./worker/remote-project.js";

// r6 (H): a reviewer decision is used once per gate instance. When the worker stops after the approved
// superstep started (the receiving agent ran) and before the next checkpoint was saved, Continue must not send the
// same decision again: the receiving agent runs 0 more times and the gate is shown again. When the worker stops
// before the approved superstep started, Continue sends the recorded decision and the agent runs once.

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const TEST_MASKS = { key: Buffer.from("7".repeat(64), "hex"), deployment: "test-deployment" };
const stores = ["SQLite", ...(url === undefined || url === "" ? [] : ["Postgres"])] as const;

/** The dev store, with its run path in SQLite or (when OMEGA_TEST_POSTGRES_URL names a database) in Postgres. */
async function openStore(root: string, kind: string) {
  const location = path.join(root, ".omega", "studio.sqlite");
  if (kind === "SQLite") return { devStore: await StudioDevStore.open({ location }), masks: undefined };
  const schema = `omega_once_842r6_${String(process.pid)}_${Math.random().toString(36).slice(2, 8)}`;
  const external = await openStudioRunStoreUrl(url!, { schema, masks: TEST_MASKS });
  cleanups.push(async () => { await external.close(); await dropPostgresStudioRunStoreSchema(url!, schema); });
  const devStore = await StudioDevStore.open({ location, runs: external.runs, runStore: {
    index: external.store.index, events: external.store.events, threads: external.store.threads, idempotency: external.store.idempotency,
    writeKeys: external.store.writeKeys, notices: external.store.notices, runProjects: external.store.runProjects, interrupts: external.store.interrupts, deletion: external.store.deletion,
    close: () => external.close()
  } });
  return { devStore, masks: external.masks };
}

it.each(stores.flatMap((store) => [
  [store, "after the approved superstep started", true],
  [store, "before the approved superstep started", false]
] as const))("%s: Continue after the worker stops %s", async (store, _label, afterStart) => {
  const fixtures = fileURLToPath(new URL("../../../.omega/studio-continue-once", import.meta.url));
  await mkdir(fixtures, { recursive: true });
  const root = await mkdtemp(path.join(fixtures, "fixture-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const ran: string[] = [];
  const model = functionModel({ id: "once-model", respond: (request) => { ran.push(request.agent.id); return `${request.agent.id} done`; } });
  const agents: AgentSpec[] = [
    { id: "source", name: "Source", instructions: "Prepare the handoff.", model: model.id, tools: [], handoffPolicies: [{ toAgentId: "target", requireApproval: true }] },
    { id: "target", name: "Target", instructions: "Handle the handoff.", model: model.id, tools: [] }
  ];
  const workflow: AgentWorkflow = {
    id: "once", name: "Once",
    nodes: agents.map(({ id }) => ({ id, kind: "agent", config: { agentId: id } })),
    edges: [{ id: "route", source: "source", target: "target" }]
  };
  const app = createOmega({ agents, providers: [model], autoTracing: false });
  const resumed: (JsonObject | undefined)[] = [];
  let stop = true;
  const execute: StudioRemoteExecute = async (_generation, attempt) => {
    const { from, options, input } = attempt;
    if (from === undefined) return app.runWorkflow(workflow, input, options);
    resumed.push(options.metadata?.workflowApprovals as JsonObject | undefined);
    if (!stop) return app.resumeWorkflow(workflow, input, { ...options, ...from });
    stop = false;
    if (!afterStart) {
      // The attempt started, then stopped before Core began the approved superstep.
      await options.onEvent?.({ kind: "workflow.started", workflowId: workflow.id,
        workflowRunId: "scripted-resume", traceId: "scripted-trace", timestamp: new Date().toISOString() });
      throw new StudioWorkerExited(12345, null, "SIGKILL", "exit");
    }
    // Forward every event up to the checkpoint that follows the approved superstep, then stop the worker there.
    let reached!: () => void;
    const atCheckpoint = new Promise<void>((resolve) => { reached = resolve; });
    let started = false;
    const onEvent = async (event: WorkflowStreamEvent) => {
      if (event.kind === "workflow.superstep.started") started = true;
      if (started && event.kind === "workflow.checkpointed") { reached(); await new Promise<never>(() => undefined); }
      await options.onEvent?.(event);
    };
    void app.resumeWorkflow(workflow, input, { ...options, ...from, onEvent }).catch(() => undefined);
    await atCheckpoint;
    throw new StudioWorkerExited(12345, null, "SIGKILL", "exit");
  };
  const project = remoteProject({ root, source: "manifest", name: "Once", secretValues: [], tracing: "off", entries: [
    { id: "once", kind: "workflow", label: "Once", source: { module: "once.ts", export: "once" },
      body: { workflow, agents, tools: [] as never[], runnable: true } }
  ] }, 1, execute);
  await mkdir(path.join(root, ".omega"), { recursive: true });
  const { devStore, masks } = await openStore(root, store);
  const server = await startStudioServer({ devStore, project, ...(masks === undefined ? {} : { sharedMasks: masks }) });
  cleanups.push(async () => { await server.close(); devStore.close(); });
  const client = new StudioClient({ baseUrl: server.url, token: server.token });

  const waiting = await client.run({ entry: "once", input: "release" });
  expect(waiting.status).toBe("waiting");
  const gate = waiting.approvals?.[0];
  expect(gate?.nodeId).toBe("target");
  expect(ran).toEqual(["source"]);
  await expect(client.resume(waiting.id, { checkpointId: waiting.lastCheckpointId!, approval: { nodeId: "target", approved: true } }))
    .rejects.toMatchObject({ status: 503 });
  await expect.poll(async () => (await client.getRun(waiting.id)).status).toBe("interrupted");
  expect((await client.getRun(waiting.id)).lastCheckpointId).toBe(waiting.lastCheckpointId);
  expect(ran).toEqual(afterStart ? ["source", "target"] : ["source"]);

  const continued = await client.send<StudioRunView>("POST", `/studio/v1/runs/${waiting.id}/continue`, {});
  if (afterStart) {
    // The decision was used by the attempt that stopped: nothing is sent again, the agent does not run again,
    // and the gate asks again.
    expect(resumed).toEqual([{ [gate!.id]: true }, undefined]);
    expect(ran).toEqual(["source", "target"]);
    expect(continued.status).toBe("waiting");
    expect(continued.approvals?.map(({ nodeId }) => nodeId)).toEqual(["target"]);
  } else {
    // The stopped attempt never started the approved superstep: Continue sends the recorded decision once.
    expect(resumed).toEqual([{ [gate!.id]: true }, { [gate!.id]: true }]);
    expect(ran).toEqual(["source", "target"]);
    expect(continued.status).toBe("succeeded");
  }
});
