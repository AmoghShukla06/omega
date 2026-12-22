// Regression tests for fork, replay, dry-run preview, and rerun honor saved breakpoints.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { agent, agentStep, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, workflowEdge } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { parseStudioForkRequest, parseStudioRerunRequest, StudioClient } from "@omega/studio-protocol";
import { afterEach, describe, expect, it } from "vitest";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function startServer() {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-fork-bp-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const token = "studio_fork_bp_test_00000000000000000000000";
  const model = functionModel({
    id: "bp-fork-deterministic",
    respond: async ({ prompt }) => `ok:${String(prompt).slice(0, 24)}`
  });
  const draftAgent = agent({ id: "draft-agent", name: "Draft", model: model.id, instructions: "Draft.", memory: false });
  const replyAgent = agent({ id: "reply-agent", name: "Reply", model: model.id, instructions: "Reply.", memory: false });
  const definition = defineWorkflow({
    id: "bp-fork-flow",
    name: "Breakpoint Fork Flow",
    steps: [
      inputStep("input"),
      agentStep("draft", draftAgent),
      agentStep("reply", replyAgent),
      outputStep("final")
    ],
    edges: [
      workflowEdge("input", "draft"),
      workflowEdge("draft", "reply"),
      workflowEdge("reply", "final")
    ]
  });
  const app = createOmega({ providers: [model], trace: new InMemoryTraceSink() });
  const server = await startStudioServer({
    token,
    devStore,
    project: {
      root: dir,
      name: "bp-fork-project",
      source: "manifest",
      secretValues: [],
      entries: [{
        id: "flow",
        kind: "workflow",
        label: "Flow",
        source: { module: "./flow.ts", export: "workflow" },
        body: {
          workflow: definition.workflow,
          agents: [],
          tools: [],
          fixture: { workflow: definition.workflow, app, definition }
        }
      }]
    }
  });
  cleanups.push(() => server.close(), () => devStore.close());
  return new StudioClient({ baseUrl: server.url, token });
}

describe("fork, replay, and rerun honor breakpoints", { timeout: 30_000 }, () => {
  it("protocol parsers accept and validate breakpoints on fork and rerun requests", () => {
    expect(parseStudioForkRequest({ checkpointId: "cp_1", breakpoints: { before: ["reply"] } }).breakpoints).toEqual({ before: ["reply"] });
    expect(parseStudioRerunRequest({ breakpoints: { before: ["reply"], after: ["draft"] } }).breakpoints).toEqual({ before: ["reply"], after: ["draft"] });
    expect(() => parseStudioForkRequest({ checkpointId: "cp_1", breakpoints: { before: [""] } })).toThrow(/breakpoints\.before/);
    expect(() => parseStudioRerunRequest({ breakpoints: { bogus: [] } })).toThrow(/breakpoints/);
  });

  it("replay/fork dry-run includes applicable breakpoints and live fork pauses before the breakpointed node", async () => {
    const api = await startServer();
    const thread = await api.createThread({ entryId: "flow", name: "bp test" });
    const initial = await api.runOnThread(thread.id, { input: "hello" });
    expect(initial.status).toBe("succeeded");

    // Pick the checkpoint right after `draft` (whose nextNodeIds includes `reply`).
    const afterDraft = initial.checkpoints.find((cp) => cp.phase === "after_superstep" && cp.nextNodeIds.includes("reply"));
    expect(afterDraft).toBeDefined();

    const preview = await api.previewFork(initial.id, { checkpointId: afterDraft!.id, breakpoints: { before: ["reply"], after: ["draft"] } });
    // `draft` is inherited (already ran before checkpoint); only `reply` is in willRun.
    expect(preview.plan.breakpoints).toEqual({ before: ["reply"] });

    const replayed = await api.fork(initial.id, { checkpointId: afterDraft!.id, breakpoints: { before: ["reply"], after: ["reply"] } });
    expect(replayed.run.status).toBe("paused");
    expect(replayed.run.pause).toMatchObject({ kind: "breakpoint", before: ["reply"] });
    expect(replayed.run.steps.some((step) => step.nodeId === "reply")).toBe(false);

    // Continuing past the `before: ["reply"]` pause runs `reply` and then honors `after: ["reply"]`.
    const afterReply = await api.continueRun(replayed.run.id, {});
    expect(afterReply.status).toBe("paused");
    expect(afterReply.pause).toMatchObject({ kind: "breakpoint", after: ["reply"] });
    expect(afterReply.steps.some((step) => step.nodeId === "reply" && step.status === "succeeded")).toBe(true);

    const finished = await api.continueRun(replayed.run.id, {});
    expect(finished.status).toBe("succeeded");
  });

  it("POST /runs/{id}/rerun honors breakpoints and pauses before the breakpointed node", async () => {
    const api = await startServer();
    const thread = await api.createThread({ entryId: "flow", name: "rerun bp" });
    const initial = await api.runOnThread(thread.id, { input: "again" });
    expect(initial.status).toBe("succeeded");

    const rerun = await api.rerun(initial.id, { breakpoints: { before: ["reply"] } });
    expect(rerun.status).toBe("paused");
    expect(rerun.pause).toMatchObject({ kind: "breakpoint", before: ["reply"] });
    expect(rerun.steps.some((step) => step.nodeId === "reply")).toBe(false);
  });
});
