// An experiment judge's params are checked against what its kind reads before any row runs: a misspelled, mistyped or
// missing param is a 422 naming it, never a silent default that fails every row (workflow.max_duration_ms {ms} used to
// score with max 1). Real in-process HTTP routes; the router fixture uses a deterministic function model.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { StudioClient, StudioClientError, type StudioExperiment, type StudioExperimentEvaluator } from "@omega/studio-protocol";
import { loadStudioProject } from "../project/entry-loader.js";
import { discoverStudioProject } from "../project/manifest.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/studio-fixture/", import.meta.url));
const TOKEN = "studio_experiment_judge_params_fixture_0000";
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function serve() {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-experiment-judge-params-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const { project } = await loadStudioProject(discoverStudioProject(FIXTURE));
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ project, devStore: store, token: TOKEN });
  cleanups.push(() => store.close(), () => server.close());
  const api = new StudioClient({ baseUrl: server.url, token: TOKEN });
  await api.addDatasetRow("cases", { input: { question: "Which lane?" } });
  const seed = async (name: string, judge: StudioExperimentEvaluator) => {
    const response = await fetch(new URL("/studio/v1/evaluators", server.url), {
      method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ name, judge })
    });
    expect(response.status).toBe(201);
  };
  const start = (evaluators: StudioExperimentEvaluator[] | Array<{ ref: string }>) => api.startExperiment({ dataset: "cases", entry: "router", evaluators });
  return { api, seed, start, url: server.url };
}

/** For a test that runs an experiment: longer than `settle` waits for one, so its message is the one that shows. */
const SETTLE_TEST_MS = 60_000;

async function settle(api: StudioClient, id: string): Promise<StudioExperiment> {
  for (const deadline = Date.now() + 30_000; Date.now() < deadline;) {
    const experiment = await api.experiment(id);
    if (experiment.status !== "running") return experiment;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`experiment ${id} did not finish`);
}

async function refusal(promise: Promise<unknown>, at: string, ...named: string[]): Promise<void> {
  const caught: unknown = await promise.then(() => undefined, (error: unknown) => error);
  expect(caught).toBeInstanceOf(StudioClientError);
  expect(caught).toMatchObject({ status: 422, code: "invalid_experiment", details: { path: at } });
  for (const word of named) expect((caught as StudioClientError).message).toContain(word);
}

describe("experiment judge params", () => {
  it("refuses workflow.max_duration_ms {ms} with a 422 naming ms and max, and scores {max} as written", async () => {
    const { api, start } = await serve();
    await refusal(start([{ kind: "workflow.max_duration_ms", params: { ms: 60_000 } }]), "$.evaluators[0].params.ms", "\"ms\"", "takes max");
    expect((await api.experiments()).experiments).toEqual([]);

    const started = await start([{ kind: "workflow.max_duration_ms", params: { max: 60_000 } }]);
    const done = await settle(api, started.id);
    expect(done.status).toBe("completed");
    expect(done.results[0]!.judges).toEqual([expect.objectContaining({ kind: "workflow.max_duration_ms", score: 1, passed: true })]);
  }, SETTLE_TEST_MS);

  it("refuses a misspelled, mistyped or missing param of every kind before any row runs", async () => {
    const { api, start } = await serve();
    const cases: Array<[StudioExperimentEvaluator, string, string]> = [
      [{ kind: "output.contains", params: { txt: "Fast" } }, "$.evaluators[0].params.txt", "text, all or any"],
      [{ kind: "output.contains" }, "$.evaluators[0].params", "needs text, all or any"],
      [{ kind: "output.contains", params: { all: [] } }, "$.evaluators[0].params.all", "non-empty list"],
      [{ kind: "workflow.max_supersteps", params: { max: "3" } }, "$.evaluators[0].params.max", "number"],
      [{ kind: "workflow.max_supersteps", params: { maxSupersteps: 3 } }, "$.evaluators[0].params.maxSupersteps", "takes max"],
      [{ kind: "workflow.max_supersteps", params: { toString: 3 } }, "$.evaluators[0].params.toString", "takes max"],
      [{ kind: "workflow.status", params: { status: "succeded" } }, "$.evaluators[0].params.status", "run status"],
      [{ kind: "workflow.no_failed_steps", params: { strict: true } }, "$.evaluators[0].params.strict", "takes no params"],
      [{ kind: "workflow.node.completed", params: { node: "fast" } }, "$.evaluators[0].params.node", "ids, id or nodes"],
      [{ kind: "workflow.node.completed" }, "$.evaluators[0].params", "needs ids, id or nodes"],
      // Core's suite check already refuses an unknown sequence mode (at the suite's evaluators) before this check runs.
      [{ kind: "workflow.node.sequence", params: { ids: ["route", "fast"], mode: "strict" } }, "$.evaluators", "mode"],
      [{ kind: "workflow.tool.called", params: { names: ["search", 1] } }, "$.evaluators[0].params.names", "list of strings"]
    ];
    for (const [evaluator, at, words] of cases) await refusal(start([evaluator]), at, words);
    expect((await api.experiments()).experiments).toEqual([]);
  });

  it("checks a registry judge's params when an experiment uses it", async () => {
    const { api, seed, start } = await serve();
    await seed("slow-check", { kind: "workflow.max_duration_ms", params: { ms: 60_000 } });
    await refusal(start([{ ref: "slow-check" }]), "$.evaluators[0].params.ms", "takes max");
    expect((await api.experiments()).experiments).toEqual([]);
  });

  it("keeps a stored evaluator's description note (omega evaluators list shows it) on any kind, as a string only", async () => {
    const { api, seed, start } = await serve();
    // The shape examples/demos/rsi-journey/walk-evaluator.ts pushes and then scores with `omega runs evaluate --evaluator`.
    await seed("noted-regex", { kind: "output.regex", params: { pattern: "[\\s\\S]*", flags: "i", description: "Any answer" } });
    const started = await start([{ ref: "noted-regex" }, { kind: "workflow.no_failed_steps", params: { description: "No step failed" } }]);
    const done = await settle(api, started.id);
    expect(done.status).toBe("completed");
    expect(done.results[0]!.judges).toEqual([
      expect.objectContaining({ kind: "output.regex", score: 1, passed: true }), expect.objectContaining({ kind: "workflow.no_failed_steps" })
    ]);
    await refusal(start([{ kind: "output.regex", params: { pattern: "x", description: 3 } }]), "$.evaluators[0].params.description", "must be a string");
  }, SETTLE_TEST_MS);

  it("keeps the documented defaults: no params for workflow.status and the max_* kinds", async () => {
    const { api, start } = await serve();
    const started = await start([{ kind: "workflow.status" }, { kind: "workflow.max_supersteps", params: { max: 100 } }, { kind: "workflow.node.completed", params: { ids: ["route"] } }]);
    expect((await settle(api, started.id)).status).toBe("completed");
  }, SETTLE_TEST_MS);

  it("POST /studio/v1/experiments returns HTTP 422 JSON naming invalid judge params before running any row", async () => {
    const { api, url } = await serve();
    const response = await fetch(new URL("/studio/v1/experiments", url), {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({
        dataset: "cases",
        entry: "router",
        evaluators: [{ kind: "workflow.max_duration_ms", params: { ms: 60_000 } }]
      })
    });
    expect(response.status).toBe(422);
    const body = await response.json() as { error: { code: string; message: string; details?: { path?: string } } };
    expect(body.error.code).toBe("invalid_experiment");
    expect(body.error.message).toContain('"ms"');
    expect(body.error.message).toContain("takes max");
    expect(body.error.details?.path).toBe("$.evaluators[0].params.ms");
    expect((await api.experiments()).experiments).toEqual([]);
  });
});
