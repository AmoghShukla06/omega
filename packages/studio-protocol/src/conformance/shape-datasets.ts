// The shape suite's datasets pass: with one runnable entry it runs it once, adds that run's first step to a
// dataset of its own (and a row written by hand), reads the row a step would make, reads, lists, edits and removes rows, starts an experiment on
// the dataset and reads it until it ends, compares experiments, and imports a local CLI outcome, each through its
// declared refusals too.
// Then it deletes the dataset, so the project's datasets are as it found them (the runs and the experiments it
// made stay, like the runs every other pass makes).

import { createId } from "@omega/core/leaf-utilities";
import type { StudioShapeCall } from "./shape-runs.js";

interface ListedEntry { readonly id: string; readonly status: string; readonly runnable: boolean }

const enc = encodeURIComponent;
const EXPERIMENT_WAIT_MS = 30_000;
const POLL_MS = 100;

export async function exerciseDatasets(
  call: StudioShapeCall, entries: readonly ListedEntry[], run?: { readonly entryId: string; readonly input: unknown }, maxBodyBytes?: number
): Promise<string[]> {
  const notApplicable: string[] = [];
  const name = `shape-suite-${createId("dataset")}`;
  const base = `/studio/v1/datasets/${enc(name)}`;
  await call("GET", "/studio/v1/datasets");
  await call("GET", "/studio/v1/datasets/bad.name");
  await call("GET", base);
  await call("GET", "/studio/v1/datasets/bad.name/versions");
  await call("GET", `${base}/versions`);
  await call("GET", "/studio/v1/datasets/bad.name/versions/v1");
  await call("GET", `${base}/versions/bad`);
  await call("GET", `${base}/versions/v1`);
  await call("DELETE", "/studio/v1/datasets/bad.name");
  await call("DELETE", base);
  await call("POST", `${base}/rows`, { body: { nope: 1 } });
  await call("POST", `${base}/rows`, { body: { step: { runId: "no-such-run", nodeId: "input" } } });
  // Bulk rows: refused (a bad name, a body that is not JSON Lines or CSV, a bad line, one over the size cap), then added.
  const bulk = `/studio/v1/datasets/${enc(`${name}-bulk`)}/rows:bulk`;
  const lines = { body: '{"input":{"shape":1},"split":"train"}\n{"input":2}\n', contentType: "application/x-ndjson" };
  await call("POST", "/studio/v1/datasets/bad.name/rows:bulk", lines);
  await call("POST", bulk, { body: { input: 1 } });
  await call("POST", bulk, { body: '{"input":1}\n{nope\n', contentType: "application/x-ndjson" });
  if (maxBodyBytes !== undefined) await call("POST", bulk, { body: `{"input":"${"x".repeat(maxBodyBytes)}"}\n`, contentType: "application/x-ndjson" });
  await call("POST", bulk, lines);
  await call("POST", bulk, { body: "input,split\n1,test\n", contentType: "text/csv" });
  await call("DELETE", `/studio/v1/datasets/${enc(`${name}-bulk`)}`);
  await call("DELETE", `/studio/v1/datasets/bad.name/rows/x`);
  await call("PATCH", `/studio/v1/datasets/bad.name/rows/x`, { body: { input: 1 } });
  await call("GET", "/studio/v1/runs/no-such-run/test-row?nodeId=input");
  await call("POST", "/studio/v1/experiments", { body: { nope: 1 } });
  await call("POST", "/studio/v1/experiments", { body: { dataset: name, entry: "no-such-entry" } });
  await call("GET", "/studio/v1/experiments?nope=1");
  await call("GET", "/studio/v1/experiments/no-such-experiment");
  await call("POST", "/studio/v1/experiments/no-such-experiment/cancel");
  await call("DELETE", "/studio/v1/experiments/no-such-experiment");
  await call("GET", "/studio/v1/experiments/no-such-experiment/compare");
  await call("GET", "/studio/v1/experiments/no-such-experiment/compare?baseline=no-such-baseline");
  await exerciseExperimentImport(call, name);
  const first = entries.find((entry) => entry.runnable);
  const runnable = run ?? (first === undefined ? undefined : { entryId: first.id, input: {} });
  if (runnable === undefined) return notApplicable;
  const ran = (await call("POST", "/studio/v1/runs", { body: { entry: runnable.entryId, input: runnable.input } })).body as
    { id?: string; steps?: Array<{ nodeId: string; superstep: number }> } | undefined;
  const step = ran?.steps?.[0];
  if (ran?.id === undefined || step === undefined) return notApplicable;
  await call("POST", `${base}/rows`, { body: { step: { runId: ran.id, nodeId: "no-such-node" } } });
  const stepRef = { runId: ran.id, nodeId: step.nodeId, superstep: step.superstep };
  const testRow = `/studio/v1/runs/${enc(ran.id)}/test-row`;
  await call("GET", `${testRow}?nodeId=${enc(step.nodeId)}&superstep=${step.superstep}`);
  await call("GET", testRow);
  await call("GET", `${testRow}?nodeId=no-such-node`);
  const added = (await call("POST", `${base}/rows`, { body: { step: stepRef } })).body as { row?: { id: string } } | undefined;
  const handRow = (await call("POST", `${base}/rows`, { body: { input: runnable.input, output: null } })).body as { row?: { id: string } } | undefined;
  await call("GET", base);
  await call("GET", `${base}/versions`);
  await call("GET", `${base}/versions/v1`);
  await call("GET", `${base}/versions/999`);
  await call("GET", "/studio/v1/datasets");
  if (handRow?.row !== undefined) {
    await call("PATCH", `${base}/rows/${enc(handRow.row.id)}`, { body: { output: { edited: true } } });
    await call("PATCH", `${base}/rows/${enc(handRow.row.id)}`, { body: {} });
    await call("DELETE", `${base}/rows/${enc(handRow.row.id)}`);
  }
  await call("PATCH", `${base}/rows/no-such-row`, { body: { input: 1 } });
  await call("DELETE", `${base}/rows/no-such-row`);
  // An experiment: refused (an evaluator core cannot use), started, listed, and read until it ends.
  await call("POST", "/studio/v1/experiments", { body: { dataset: name, entry: runnable.entryId, evaluators: [{ kind: "trace.count" }] } });
  if (added?.row !== undefined) {
    const started = (await call("POST", "/studio/v1/experiments", {
      body: { dataset: name, entry: runnable.entryId, preset: null, evaluators: [{ kind: "workflow.status", params: { status: "succeeded" } }] }
    })).body as { id?: string } | undefined;
    await call("GET", `/studio/v1/experiments?dataset=${enc(name)}&entry=${enc(runnable.entryId)}`);
    if (started?.id !== undefined) {
      await waitForExperiment(call, started.id);
      // Compared with itself: the same entry on the same dataset, so a comparison with nothing changed in its checks.
      await call("GET", `/studio/v1/experiments/${enc(started.id)}/compare?baseline=${enc(started.id)}`);
      // Against one scored by other checks: refused (422), since the checks, not the setting, would decide it.
      const other = (await call("POST", "/studio/v1/experiments", {
        body: { dataset: name, entry: runnable.entryId, preset: null, evaluators: [{ kind: "workflow.no_failed_steps" }] }
      })).body as { id?: string } | undefined;
      if (other?.id !== undefined) {
        await waitForExperiment(call, other.id);
        await call("GET", `/studio/v1/experiments/${enc(other.id)}/compare?baseline=${enc(started.id)}`);
        await call("POST", `/studio/v1/experiments/${enc(other.id)}/cancel`);
        await call("DELETE", `/studio/v1/experiments/${enc(other.id)}`);
      }
      const cancelled = (await call("POST", "/studio/v1/experiments", {
        body: { dataset: name, entry: runnable.entryId, preset: null, evaluators: [{ kind: "workflow.status", params: { status: "succeeded" } }] }
      })).body as { id?: string } | undefined;
      if (cancelled?.id !== undefined) {
        const cancelRes = await call("POST", `/studio/v1/experiments/${enc(cancelled.id)}/cancel`);
        if (cancelRes.status !== 200) notApplicable.push("cancelExperiment 200");
        await waitForExperiment(call, cancelled.id);
        await call("DELETE", `/studio/v1/experiments/${enc(cancelled.id)}`);
      }
    }
    const evaluatorName = `shape-${name.slice(-24).toLowerCase().split("_").join("-")}`;
    await call("POST", "/studio/v1/evaluators", { body: { name: evaluatorName, judge: { kind: "workflow.status", params: { status: "succeeded" } } } });
    try {
      const referenced = (await call("POST", "/studio/v1/experiments", {
        body: { dataset: name, entry: runnable.entryId, preset: null, evaluators: [{ ref: `${evaluatorName}@1` }] }
      })).body as { id?: string } | undefined;
      if (referenced?.id !== undefined) await waitForExperiment(call, referenced.id);
    } finally {
      await call("DELETE", `/studio/v1/evaluators/${enc(evaluatorName)}`);
    }
  }
  await call("DELETE", base);
  return notApplicable;
}

/**
 * A local CLI outcome imported (no run needed): refused (a body that is not an object, a blocked outcome), imported,
 * imported again as the idempotent match, refused with other results under the same id, then deleted, so the project's
 * experiments are as the suite found them.
 */
async function exerciseExperimentImport(call: StudioShapeCall, dataset: string): Promise<void> {
  const path = "/studio/v1/experiments/import";
  const id = createId("shape-import");
  const outcome = (score: number) => ({
    goal: "Shape suite import", variantResults: [{ variant: { id: "baseline", descriptor: {} }, score, passed: score > 0 }]
  });
  const body = { id, dataset, entry: "shape-suite-entry", outcome: outcome(1) };
  await call("POST", path, { body: [] });
  await call("POST", path, { body: { ...body, outcome: { ...outcome(1), blocked: true } } });
  const imported = await call("POST", path, { body });
  if (imported.status !== 201) return;
  await call("POST", path, { body });
  await call("POST", path, { body: { ...body, outcome: outcome(0) } });
  await call("DELETE", `/studio/v1/experiments/${enc(id)}`);
}

async function waitForExperiment(call: StudioShapeCall, id: string): Promise<void> {
  const deadline = Date.now() + EXPERIMENT_WAIT_MS;
  while (Date.now() < deadline) {
    const read = (await call("GET", `/studio/v1/experiments/${enc(id)}`)).body as { status?: string } | undefined;
    if (read?.status !== "running") return;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}
