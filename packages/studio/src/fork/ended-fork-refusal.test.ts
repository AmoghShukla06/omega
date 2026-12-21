// JOURNEY-STUDIO step 7 at the API: a finished run's final checkpoint is refused for a fork or a replay
// (422 checkpoint_not_replayable, its Preview the same), and an edit of the last step's output, where the run ended,
// previews as a fork that runs nothing (no next step before or after it), the plan the Studio page refuses with the
// step before it. An edit at the step before runs the last step again. Nothing here creates a run.
// Real /studio/v1 routes in process on a file-backed dev store, with a deterministic function model.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  agent,
  agentStep,
  createOmega,
  defineWorkflow,
  InMemoryTraceSink,
  inputStep,
  outputStep,
  workflowEdge,
} from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient, StudioClientError } from "@omega/studio-protocol";
import type { StudioProject, StudioProjectEntry } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function deskEntry(): StudioProjectEntry {
  const model = functionModel({
    id: "ome40-ended-fork-echo",
    respond: async () => "Order 42 ships on Monday.",
  });
  const support = agent({
    id: "support-agent",
    name: "Support",
    model: model.id,
    instructions: "Answer.",
    memory: false,
  });
  const definition = defineWorkflow({
    id: "desk",
    name: "Desk",
    steps: [inputStep("input"), agentStep("support", support), outputStep("final")],
    edges: [workflowEdge("input", "support"), workflowEdge("support", "final")],
  });
  const app = createOmega({ providers: [model], trace: new InMemoryTraceSink() });
  const workflow = definition.workflow;
  return {
    id: "desk",
    kind: "workflow",
    label: "desk",
    source: { module: "./entries/desk.ts", export: "workflow" },
    body: {
      workflow,
      agents: [],
      tools: [],
      fixture: { workflow, app: app as never, definition: definition as never },
    },
  };
}

async function start() {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-ended-fork-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const project: StudioProject = {
    name: "ended-fork",
    root: dir,
    source: "manifest",
    secretValues: [],
    entries: [deskEntry()],
  };
  const server = await startStudioServer({ project, devStore });
  cleanups.push(async () => {
    await server.close();
    devStore.close();
  });
  return new StudioClient({ baseUrl: server.url, token: server.token });
}

async function refusal(promise: Promise<unknown>): Promise<StudioClientError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof StudioClientError) return error;
    throw error;
  }
  throw new Error("expected a refusal");
}

describe("a fork where a finished run ended (JOURNEY-STUDIO step 7)", () => {
  it("refuses the finished checkpoint (422 checkpoint_not_replayable); the last step's edit runs nothing; the step before runs Output", async () => {
    const client = await start();
    const thread = await client.createThread({ entryId: "desk" });
    const run = await client.runOnThread(thread.id, { input: { message: "Where is order 42?" } });
    expect(run.status).toBe("succeeded");
    const finished = run.checkpoints.at(-1)!;
    expect(finished.phase).toBe("finished");

    for (const call of [
      client.previewFork(run.id, { checkpointId: finished.id }),
      client.fork(run.id, { checkpointId: finished.id }),
    ]) {
      const refused = await refusal(call);
      expect([refused.status, refused.code]).toEqual([422, "checkpoint_not_replayable"]);
      expect(refused.message).toContain("Replay from an earlier step");
    }

    const steps = run.checkpoints.filter((item) => item.phase === "after_superstep");
    const last = steps.find((item) => item.completedNodeIds.includes("final"))!;
    expect(last.nextNodeIds).toEqual([]);
    const ended = await client.previewFork(run.id, {
      checkpointId: last.id,
      patch: [{ nodeId: "final", op: "replace", path: "", value: "Edited final answer." }],
    });
    expect(ended.plan).toMatchObject({
      kind: "fork",
      wasFrontier: [],
      frontier: [],
      willRun: [],
      editedNodeIds: ["final"],
    });

    const before = steps.find(
      (item) =>
        item.completedNodeIds.includes("support") && !item.completedNodeIds.includes("final"),
    )!;
    expect(before.nextNodeIds).toEqual(["final"]);
    const onward = await client.previewFork(run.id, {
      checkpointId: before.id,
      patch: [{ nodeId: "support", op: "replace", path: "", value: "Edited answer." }],
    });
    expect(onward.plan).toMatchObject({
      kind: "fork",
      frontier: ["final"],
      willRun: ["final"],
      editedNodeIds: ["support"],
    });

    expect((await client.listRuns()).runs).toHaveLength(1);
  });
});
