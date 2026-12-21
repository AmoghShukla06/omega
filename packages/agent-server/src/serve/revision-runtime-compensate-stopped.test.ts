// on a stopped deployment, a candidate that carries the stop takes admission; if the deploy then compensates (the candidate
// committed but did not serve), the retained boot that serves stopped re-elects stopped too, so the stop never strands the cutover
// in a reconcile loop. Real SQLite store, real revision runtimes (no mocks). A boot that does not carry the stop is still refused.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioDevStore } from "@omega/studio";
import { afterEach, describe, expect, it } from "vitest";
import { createRevisionRuntime } from "./revision-runtime.js";

const SCRATCH = fileURLToPath(new URL("../../.omega", import.meta.url));
const DEPLOYMENT = "compensate-stopped-fixture";
const cleanups: Array<() => void | Promise<unknown>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

/** Revision 1 is active and the deployment is stopped (`mode`); a candidate of revision 2 that carries the stop takes admission. */
async function stoppedCutover(mode: "stopped" | "emergency") {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "compensate-stopped-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  cleanups.push(() => store.close());
  const first = createRevisionRuntime({ name: DEPLOYMENT, revision: 1 }, { expectedAdmissionGeneration: 0, leaseMs: 300_000 });
  first.start(store, () => {});
  cleanups.push(() => first.stop());
  expect(await store.revisionLedger.writeDeploymentControl({ deploymentId: DEPLOYMENT, runtime: first.identity, expectedVersion: 0, mode, actor: "omega deploy" }))
    .toEqual({ written: true, version: 1 });
  const next = createRevisionRuntime({ name: DEPLOYMENT, revision: 2 }, { expectedAdmissionGeneration: 1, leaseMs: 300_000 });
  next.start(store, () => {}, 1, "cutover-op", undefined, { expectedOwner: first.identity, carriedStop: true });
  cleanups.push(() => next.stop());
  const request = { operationId: "compensate-op", expectedAdmissionGeneration: 2, runtime: first.identity, candidate: next.identity };
  const admission = () => store.sqlite.prepare("SELECT generation, identity FROM studio_admission WHERE deployment_id = ?").get(DEPLOYMENT);
  return { store, first, next, request, admission };
}

describe("compensation on a stopped deployment", () => {
  it.each(["stopped", "emergency"] as const)("OME57-COMP-1: the carried-stop candidate took admission while %s; the retained boot that serves stopped re-elects", async (mode) => {
    const f = await stoppedCutover(mode);
    expect(f.admission()).toMatchObject({ generation: 2, identity: JSON.stringify(f.next.identity) });
    expect(f.first.compensate(f.request, true)).toMatchObject({ phase: "active", committedAdmissionGeneration: 3 });
    expect(f.admission()).toMatchObject({ generation: 3, identity: JSON.stringify(f.first.identity) });
    // The stop is kept: the row still refuses runs.
    expect((await f.store.revisionLedger.readDeploymentControl(DEPLOYMENT))?.mode).toBe(mode);
    await expect(f.store.revisionLedger.assertDeploymentRunning(DEPLOYMENT)).rejects.toMatchObject({ code: "deployment_stopped" });
  });

  it.each(["stopped", "emergency"] as const)("OME57-COMP-2 GUARD: a retained boot that does not carry the stop is still refused while %s", async (mode) => {
    const f = await stoppedCutover(mode);
    expect(() => f.first.compensate(f.request)).toThrow("Revision admission refused: stopped");
    expect(f.admission()).toMatchObject({ generation: 2, identity: JSON.stringify(f.next.identity) });
  });
});
