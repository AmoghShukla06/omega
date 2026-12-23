import { readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  agentStep, approvalStep, CompositeTraceSink, createOmega, defineWorkflow, OtelEgressSink, workflowEdge, type TraceEvent
} from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { withStudioToken, type StudioInterrupt, type StudioRunView } from "@omega/studio-protocol";
import { studioTraceDirectory } from "../calls/local-trace.js";
import type { StudioProject } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { StudioReviewerNotes } from "./reviewer-notes.js";

const NOTE = 'Reviewer requested "invoice adjustments".';
const REASON = "Reviewer cited the draft reconciliation.";
const WITHHELD = "reviewer note withheld";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function setup(contentLane: "local" | "off", required: boolean) {
  const root = await mkdtemp(join(tmpdir(), "omega-studio-review-content-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const location = join(root, "studio.sqlite");
  const devStore = await StudioDevStore.open({ location });
  cleanups.push(() => devStore.close());
  const exported: string[] = [];
  const otlp = new OtelEgressSink({ endpoint: "http://collector.invalid", captureMessageContent: true, fetch: async (_url, options) => {
    exported.push(String(options?.body));
    return new Response(null, { status: 204 });
  } });
  cleanups.push(() => otlp.close());
  const localTrace: TraceEvent[] = [];
  const agent = { id: "revise", name: "Revise", model: "review-model", instructions: "Read the review." };
  const provider = functionModel({ id: agent.model, respond: ({ messages }) => {
    expect(messages.at(-1)?.content).toBe(`Revise using ${NOTE}`);
    return `Processed: ${NOTE}`;
  } });
  const app = createOmega({ providers: [provider], agents: [agent], trace: new CompositeTraceSink([{ record: (event) => { localTrace.push(event); } }, otlp]), autoTracing: false });
  const gate = approvalStep("review", { approvalId: "review", reason: "Check the invoice." });
  const flow = defineWorkflow({ id: "approval-content", name: "Approval content", steps: required ? [gate] : [gate, agentStep("revise", agent, { input: "Revise using {{nodes.review.response}}" })],
    edges: required ? [] : [workflowEdge("review", "revise", { condition: { path: "output.approved", equals: false } })] });
  const project: StudioProject = { root, source: "manifest", name: "Reviews", secretValues: [], entries: [{ id: "review", kind: "workflow", label: "Review",
    source: { module: "review.ts", export: "review" }, body: { workflow: flow.workflow, agents: [], tools: [], fixture: { workflow: flow.workflow, definition: flow, app } } }] };
  const server = await startStudioServer({ project, devStore, contentLane });
  cleanups.push(() => server.close());
  const request = async (route: string, body?: unknown) => {
    const res = await fetch(server.url + "/studio/v1" + route, withStudioToken(server.token, body === undefined ? undefined : {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body)
    }));
    const text = await res.text();
    expect(res.ok, `${route}: ${text}`).toBe(true);
    return text;
  };
  const initial = JSON.parse(await request("/runs", { entry: "review", input: "Invoice" })) as StudioRunView;
  expect(initial.status).toBe("waiting");
  const runPath = `/runs/${initial.id}`;
  const { interrupts: [row] } = JSON.parse(await request(`/interrupts?runId=${initial.id}`)) as { interrupts: StudioInterrupt[] };
  const result = await request(`/interrupts/${row!.id}/resolve`, required ? { decision: "reject", reason: REASON } : { decision: "respond", response: NOTE, reason: REASON });
  await otlp.flush();
  return { result, runPath, request, exported: exported.join("\n"), localTrace, runId: initial.id, devStore, location };
}

it.each(["off", "local"] as const)("applies the %s lane to a workflow review note without changing the model input", async (lane) => {
  const studio = await setup(lane, false);
  const detail = JSON.parse(await studio.request(studio.runPath)) as StudioRunView;
  expect(detail.status).toBe("succeeded");
  const tree = JSON.parse(await studio.request(`${studio.runPath}/trace-tree`));
  const note = (lane === "off" ? WITHHELD : NOTE);
  expect.soft(JSON.stringify(tree)).toContain(JSON.stringify(note));
  expect.soft(detail.steps.find((step) => step.nodeId === "review" && step.status === "succeeded")?.output)
    .toMatchObject({ responded: true, response: note, reason: lane === "off" ? WITHHELD : REASON });
  expect.soft(studio.exported).toContain(lane === "off" ? WITHHELD : "invoice adjustments");
  if (lane === "off") {
    const copies = {
      tree, detail, otlp: studio.exported, stream: await studio.request(`${studio.runPath}/stream?mode=events`),
      state: JSON.parse(await studio.request(`${studio.runPath}/state`)), log: await studio.devStore.runStore.events.list(studio.runId),
      trace: JSON.parse(await studio.request(`${studio.runPath}/trace`)),
      calls: JSON.parse(await studio.request(`${studio.runPath}/calls?nodeId=revise`))
    };
    for (const [name, copy] of Object.entries(copies)) {
      expect.soft(JSON.stringify(copy), name).not.toContain("invoice adjustments");
      expect.soft(JSON.stringify(copy), name).not.toContain(REASON);
    }
  }
});

it("withholds a rejected review reason from failure events, traces and trace files", async () => {
  const studio = await setup("off", true);
  const detail = JSON.parse(await studio.request(studio.runPath)) as StudioRunView;
  expect(detail.status).toBe("refused");
  const core = JSON.stringify(studio.localTrace);
  await studio.request(`${studio.runPath}/trace`);
  const file = await readFile(join(studioTraceDirectory(studio.location), `${studio.runId}.json`), "utf8");
  for (const [name, data] of Object.entries({ core, file, detail: JSON.stringify(detail), tree: await studio.request(`${studio.runPath}/trace-tree`) })) {
    expect.soft(data, name).toContain(WITHHELD);
    expect.soft(data, name).not.toContain(REASON);
  }
});


it("masks short review text inside outputs without changing the enclosing status or identity", () => {
  const notes = new StudioReviewerNotes();
  notes.readDecision({ response: "succeeded" });
  const output = { status: "succeeded", id: "succeeded", vendorIds: ["succeeded"], type: "succeeded" };
  expect(notes.redact({ status: "succeeded", id: "succeeded", output })).toEqual({
    status: "succeeded", id: "succeeded", output: { status: WITHHELD, id: WITHHELD, vendorIds: [WITHHELD], type: WITHHELD }
  });
});

it("masks the notes of decisions kept by bound ID", () => {
  const notes = new StudioReviewerNotes({ studioBoundApprovals: {
    "approval:v1:a": { approvalId: "release", decision: { approved: false, reason: REASON } },
    "approval:v1:b": { approvalId: "release", decision: { approved: false, response: NOTE } }
  } });
  expect(notes.redact({ output: `${REASON} ${NOTE}` })).toEqual({ output: `${WITHHELD} ${WITHHELD}` });
});
