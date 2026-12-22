// Compare (the change-and-experiment loop) over the real HTTP routes, in one process: one workflow entry, `triage`,
// whose only fake is its model, a function model (scripted, deterministic) that names the order id only when its
// instructions ask for it. Two experiments on one dataset: as written (the check "the output contains A-1001" fails on
// both rows), then under a preset whose instructions ask for the order id (it passes on both). The server compares them
// with core's compareWorkflowEvalRuns, and the verdict, read from the checks only, is Better.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agent, agentStep, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, type ModelRequest } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient, StudioClientError, type StudioExperiment, type StudioExperimentEvaluator } from "@omega/studio-protocol";
import type { StudioProject } from "../project/types.js";
import { loadWorkflowEntry } from "../project/kinds/workflow.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const SOURCE_INSTRUCTIONS = "Answer the customer about their order.";
const PRECISE = "Answer the customer about their order. Always name the order id.";
const PRECISE_BUT_SLOW = `${PRECISE} Take your time.`;
const CHECK: StudioExperimentEvaluator[] = [{ kind: "output.contains", params: { text: "A-1001" } }];

const textOf = (content: ModelRequest["messages"][number]["content"]) =>
  typeof content === "string" ? content : content.map((part) => ("text" in part ? part.text : "")).join("");

const model = functionModel({
  id: "triage-function-deterministic",
  respond: async (request) => {
    const system = textOf(request.messages.find((message) => message.role === "system")?.content ?? "");
    const asked = textOf(request.messages.filter((message) => message.role === "user").at(-1)?.content ?? "");
    const order = asked.match(/[A-Z]-\d+/)?.[0] ?? "unknown";
    // A question that says "slowly", or instructions that say "Take your time", are answered after a pause: an experiment on it is seen running, or is slower.
    if (asked.includes("slowly") || system.includes("Take your time")) await new Promise((resolve) => setTimeout(resolve, 1_500));
    if (system.includes("only-a")) return order === "A-1001" ? `Order ${order} is on its way.` : "Your order is on its way.";
    if (system.includes("only-b")) return order === "B-2002" ? `Order ${order} is on its way.` : "Your order is on its way.";
    return system.includes("name the order id") ? `Order ${order} is on its way.` : "Your order is on its way.";
  }
});
const triageAgent = agent({ id: "triage-agent", name: "Triage", model: model.id, instructions: SOURCE_INSTRUCTIONS, memory: false });
const workflow = defineWorkflow({ id: "triage", name: "Triage", steps: [inputStep("input"), agentStep("triage", triageAgent), outputStep("final")] });

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function serve(): Promise<{ readonly api: StudioClient; readonly url: string; readonly token: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-compare-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const app = createOmega({ providers: [model], trace: new InMemoryTraceSink() });
  const project: StudioProject = {
    name: "compare-test", root: dir, source: "manifest", secretValues: [],
    entries: [{
      id: "triage", kind: "workflow", label: "Triage", source: { module: "./triage.ts", export: "workflow" },
      body: loadWorkflowEntry(workflow, { module: { app, workflow }, where: "./triage.ts#workflow" })
    }]
  };
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ project, devStore: store });
  cleanups.push(() => store.close(), () => server.close());
  return { api: new StudioClient({ baseUrl: server.url, token: server.token }), url: server.url, token: server.token };
}

async function settle(api: StudioClient, id: string): Promise<StudioExperiment> {
  for (const deadline = Date.now() + 30_000; Date.now() < deadline; await new Promise((resolve) => setTimeout(resolve, 50))) {
    const experiment = await api.experiment(id);
    if (experiment.status !== "running") return experiment;
  }
  throw new Error(`experiment ${id} did not end`);
}

async function refusal(promise: Promise<unknown>): Promise<StudioClientError> {
  const error = await promise.then(() => undefined, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(StudioClientError);
  return error as StudioClientError;
}

describe("Compare two experiments (scripted, deterministic function model)", () => {
  it("a setting that names the order id is Better, by the checks, row by row; the comparison is core's compareWorkflowEvalRuns", async () => {
    const { api } = await serve();
    await api.addDatasetRow("orders", { input: "Where is order A-1001?" });
    await api.addDatasetRow("orders", { input: "Has A-1001 shipped?" });
    const asWritten = await settle(api, (await api.startExperiment({ dataset: "orders", entry: "triage", preset: null, evaluators: CHECK })).id);
    expect(asWritten.results.map((result) => result.passed)).toEqual([false, false]);
    const precise = await api.createPreset("triage", { name: "Precise", config: { instructions: PRECISE } });
    const changed = await settle(api, (await api.startExperiment({
      dataset: "orders", entry: "triage", preset: { id: precise.id }, evaluators: CHECK
    })).id);
    expect(changed.results.map((result) => result.passed)).toEqual([true, true]);

    const comparison = await api.compareExperiments(changed.id, asWritten.id);
    expect(comparison).toMatchObject({
      baselineId: asWritten.id, candidateId: changed.id, entryId: "triage", dataset: "orders", verdict: "better",
      baselinePreset: null, candidatePreset: { id: precise.id, name: "Precise", version: 1 }
    });
    // Core's own fields: the passed cases went 0 -> 2, its direction counts that as an improvement.
    expect(comparison.changes.find((change) => change.id === "coverage.passedCases")).toMatchObject({ from: 0, to: 2, direction: "improved" });
    expect(comparison.changes.find((change) => change.id === "status.passed")).toMatchObject({ from: false, to: true, direction: "improved" });
    expect(comparison.improvements).toBeGreaterThan(0);
    // Core also compares the average duration (more than 25 ms slower is a regression), and its status and summary follow. This machine decides whether
    // the second experiment was that much slower, so nothing else may have regressed, and the summary must say what the changes say.
    const regressed = comparison.changes.filter((change) => change.direction === "regressed").map((change) => change.id);
    expect(regressed.filter((id) => id !== "duration.averageMs")).toEqual([]);
    expect(comparison.regressions).toBe(regressed.length);
    expect(comparison.status).toBe(regressed.length === 0 ? "improved" : "regressed");
    expect(comparison.summary).toContain(comparison.status);
    expect(comparison.rows.map((row) => [row.baseline?.passed, row.candidate?.passed, row.direction]))
      .toEqual([[false, true, "improved"], [false, true, "improved"]]);
    // Backwards it is Worse; against itself it is Same.
    expect((await api.compareExperiments(asWritten.id, changed.id)).verdict).toBe("worse");
    expect((await api.compareExperiments(changed.id, changed.id)).verdict).toBe("same");
  }, 60_000);

  it("a slower setting that passes the checks is still Better: core's status and summary report the duration, the verdict does not", async () => {
    const { api } = await serve();
    await api.addDatasetRow("orders", { input: "Where is order A-1001?" });
    const asWritten = await settle(api, (await api.startExperiment({ dataset: "orders", entry: "triage", preset: null, evaluators: CHECK })).id);
    const slow = await api.createPreset("triage", { name: "Slow", config: { instructions: PRECISE_BUT_SLOW } });
    const changed = await settle(api, (await api.startExperiment({ dataset: "orders", entry: "triage", preset: { id: slow.id }, evaluators: CHECK })).id);
    const comparison = await api.compareExperiments(changed.id, asWritten.id);
    expect(comparison.changes.filter((change) => change.direction === "regressed").map((change) => change.id)).toEqual(["duration.averageMs"]);
    expect(comparison).toMatchObject({ verdict: "better", status: "regressed", regressions: 1, criticalRegressions: 0 });
    expect(comparison.summary).toContain("regressed");
  }, 60_000);
  it("refuses what it cannot compare fairly: an unknown id (404), no baseline (400), different checks (422), one still running (409)", async () => {
    const { api, url, token } = await serve();
    await api.addDatasetRow("orders", { input: "Where is order A-1001?" });
    const first = await settle(api, (await api.startExperiment({ dataset: "orders", entry: "triage", preset: null, evaluators: CHECK })).id);
    expect((await refusal(api.compareExperiments(first.id, "no-such-experiment"))).status).toBe(404);
    const noBaseline = await fetch(`${url}/studio/v1/experiments/${encodeURIComponent(first.id)}/compare`, { headers: { authorization: `Bearer ${token}` } });
    expect([noBaseline.status, (await noBaseline.json()).error.code]).toEqual([400, "invalid_request"]);
    const other = await settle(api, (await api.startExperiment({
      dataset: "orders", entry: "triage", preset: null, evaluators: [{ kind: "workflow.status", params: { status: "succeeded" } }]
    })).id);
    const scoredOtherwise = await refusal(api.compareExperiments(other.id, first.id));
    expect([scoredOtherwise.status, scoredOtherwise.code]).toEqual([422, "invalid_experiment"]);
    await api.addDatasetRow("orders", { input: "Answer slowly: has A-1001 shipped?" });
    const running = await api.startExperiment({ dataset: "orders", entry: "triage", preset: null, evaluators: CHECK });
    const busy = await refusal(api.compareExperiments(running.id, first.id));
    expect([busy.status, busy.code]).toEqual([409, "experiment_running"]);
    await settle(api, running.id);
  }, 60_000);

  it("labels offsetting per-row improvements and regressions as Mixed instead of Same", async () => {
    const { api } = await serve();
    await api.addDatasetRow("orders", { input: "Where is order A-1001?" });
    await api.addDatasetRow("orders", { input: "Where is order B-2002?" });
    const evals: StudioExperimentEvaluator[] = [{ kind: "output.regex", params: { pattern: "Order [A-Z]-\\d+" } }];
    const onlyA = await api.createPreset("triage", { name: "OnlyA", config: { instructions: "only-a" } });
    const onlyB = await api.createPreset("triage", { name: "OnlyB", config: { instructions: "only-b" } });
    const base = await settle(api, (await api.startExperiment({ dataset: "orders", entry: "triage", preset: { id: onlyA.id }, evaluators: evals })).id);
    const cand = await settle(api, (await api.startExperiment({ dataset: "orders", entry: "triage", preset: { id: onlyB.id }, evaluators: evals })).id);
    expect(base.results.map((r) => r.passed)).toEqual([true, false]);
    expect(cand.results.map((r) => r.passed)).toEqual([false, true]);
    const comparison = await api.compareExperiments(cand.id, base.id);
    expect(comparison.rows.map((r) => r.direction)).toEqual(["regressed", "improved"]);
    expect(comparison.verdict).toBe("mixed");
  }, 60_000);
});
