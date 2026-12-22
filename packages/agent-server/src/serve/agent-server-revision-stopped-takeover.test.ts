// a candidate that carries its deployment's stop (OMEGA_DEPLOYMENT_STOPPED) takes over from a live predecessor while the
// shared control row stays stopped/emergency; one that does not carry it is still refused. Real SQLite store, real candidate.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioDevStore } from "@omega/studio";
import { afterEach, describe, expect, it } from "vitest";
import { prepareAgentServerRevision, RevisionActivationError } from "./agent-server-revision.js";
import type { RevisionActivationReceipt, RevisionActivationRequest, RevisionControlRuntime } from "./revision-control.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega", import.meta.url));
const DEPLOYMENT = "stopped-takeover-fixture";
const cleanups: Array<() => void | Promise<unknown>> = [];
afterEach(async () => {
  const errors: unknown[] = [];
  for (const close of cleanups.splice(0).reverse()) {
    try { await close(); } catch (error) { errors.push(error); }
  }
  if (errors.length) throw new AggregateError(errors, "Fixture cleanup failed");
});

type Mode = "stopped" | "emergency";
async function fixture(stop: Mode | undefined, candidateEnv: Record<string, string>, options: { lostContainer?: boolean } = {}) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "stopped-takeover-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const location = path.join(dir, "studio.sqlite");
  const store = await StudioDevStore.open({ location });
  cleanups.push(() => store.close());
  const old = { deploymentId: DEPLOYMENT, revision: 1, runtimeId: "old-process", incarnation: "old-boot" };
  store.revisionOwnership.register(old, 300_000);
  store.revisionOwnership.activate(old, 0, 1);
  if (stop !== undefined) {
    const current = await store.revisionLedger.readDeploymentControl(DEPLOYMENT);
    const written = await store.revisionLedger.writeDeploymentControl({ deploymentId: DEPLOYMENT, runtime: old, expectedVersion: current?.version ?? 0, mode: stop, actor: "synthetic-operator", reason: "fixture stop" });
    expect(written.written).toBe(true);
    await expect(store.revisionLedger.assertDeploymentRunning(DEPLOYMENT)).rejects.toMatchObject({ code: "deployment_stopped" });
  }
  if (options.lostContainer) {
    expect(store.sqlite.prepare("UPDATE studio_runtime_leases SET expires_at = 0 WHERE identity = ?").run(JSON.stringify(old)).changes).toBe(1);
  }
  const prepared = prepareAgentServerRevision({
    projectPath: FIXTURE, storePath: location, host: "127.0.0.1", port: 0, token: "fixture-only-stopped-takeover", graceMs: 8_000,
    env: { OMEGA_DEPLOY_NAME: DEPLOYMENT, OMEGA_DEPLOY_REVISION: "2", ...candidateEnv }
  });
  cleanups.push(() => prepared.close());
  const ready = await prepared.ready() as { readonly runtime?: RevisionControlRuntime };
  const runtime = ready.runtime ?? { ...old, revision: 2, runtimeId: "unbound", incarnation: "unbound-boot" };
  const request: RevisionActivationRequest = { operationId: "stopped-takeover", runtime, expectedAdmissionGeneration: 1 };
  const activate = prepared.activate as unknown as (request: RevisionActivationRequest) => Promise<RevisionActivationReceipt>;
  const admission = () => store.sqlite.prepare("SELECT generation, identity FROM studio_admission WHERE deployment_id = ?").get(DEPLOYMENT) as { generation: number; identity: string };
  return { store, prepared, request, activate, admission, old };
}
const refusedRun = (stop: { assertRunning(admitted?: boolean): void }) => expect(() => stop.assertRunning(false)).toThrow(expect.objectContaining({ code: "deployment_stopped", status: 503 }));

describe("carried stop takeover", () => {
  it.each([["1", "stopped"], ["true", "stopped"], ["1", "emergency"]] as const)(
    "OME57-AS-1: a candidate with OMEGA_DEPLOYMENT_STOPPED=%s takes over a live predecessor while the deployment is in %s mode, stays stopped, and resumes",
    async (value, mode) => {
      const f = await fixture(mode, { OMEGA_DEPLOYMENT_STOPPED: value });
      const receipt = await f.activate(f.request);
      expect(receipt).toMatchObject({ phase: "active", committedAdmissionGeneration: 2 });
      expect(f.admission().generation).toBe(2);
      expect(JSON.parse(f.admission().identity)).toMatchObject({ revision: 2 });
      expect(JSON.parse(f.admission().identity)).toEqual(expect.objectContaining({ deploymentId: DEPLOYMENT, runtimeId: receipt.runtime.runtimeId, incarnation: receipt.runtime.incarnation }));
      // The control row is untouched by the takeover: runs stay refused.
      const control = await f.store.revisionLedger.readDeploymentControl(DEPLOYMENT);
      expect(control?.mode).toBe(mode);
      await expect(f.store.revisionLedger.assertDeploymentRunning(DEPLOYMENT)).rejects.toMatchObject({ code: "deployment_stopped" });
      const stop = f.prepared.deploymentStop!();
      expect(stop.state().stopped).not.toBeNull();
      refusedRun(stop);
      await stop.resume({ by: "omega deploy", version: control!.version });
      expect(stop.state().stopped).toBeNull();
      await expect(f.store.revisionLedger.assertDeploymentRunning(DEPLOYMENT)).resolves.toBeUndefined();
      expect(() => stop.assertRunning(false)).not.toThrow();
    }, 60_000);

  it("OME57-AS-2: LOST CONTAINER, a carried-stop candidate takes over a predecessor whose lease expired while stopped, and is stopped", async () => {
    const f = await fixture("stopped", { OMEGA_DEPLOYMENT_STOPPED: "1" }, { lostContainer: true });
    await expect(f.activate(f.request)).resolves.toMatchObject({ phase: "active", committedAdmissionGeneration: 2 });
    expect(JSON.parse(f.admission().identity)).toMatchObject({ revision: 2 });
    expect(f.prepared.deploymentStop!().state().stopped).not.toBeNull();
    refusedRun(f.prepared.deploymentStop!());
  }, 60_000);

  it("OME57-AS-3: GUARD, a candidate without OMEGA_DEPLOYMENT_STOPPED is refused while the deployment is stopped and admission stays with revision 1", async () => {
    const f = await fixture("stopped", {});
    await expect(f.activate(f.request)).rejects.toMatchObject({ committedAdmissionGeneration: undefined, message: "Activation failed before admission commit" });
    expect(f.admission().generation).toBe(1);
    expect(JSON.parse(f.admission().identity)).toMatchObject({ revision: 1 });
  }, 60_000);

  it("OME57-AS-4: the refused candidate's activation error carries the fixed stopped refusal as its cause", async () => {
    const f = await fixture("stopped", {});
    const error = await f.activate(f.request).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RevisionActivationError);
    const cause = Object.getOwnPropertyDescriptor(error, "cause")?.value as Error | undefined;
    expect(cause).toBeInstanceOf(Error);
    expect(cause?.message).toBe("Revision admission refused: stopped");
  }, 60_000);

  it("OME57-AS-5: GUARD, a candidate without the env is refused while the deployment is in emergency mode", async () => {
    const f = await fixture("emergency", {});
    await expect(f.activate(f.request)).rejects.toMatchObject({ message: "Activation failed before admission commit" });
    expect(f.admission().generation).toBe(1);
  }, 60_000);

  it("OME57-AS-6: GUARD, a carried-stop candidate with a stale expected generation is still refused (barrier is not skipped)", async () => {
    const f = await fixture("stopped", { OMEGA_DEPLOYMENT_STOPPED: "1" });
    await expect(f.activate({ ...f.request, expectedAdmissionGeneration: 0 })).rejects.toMatchObject({ committedAdmissionGeneration: undefined, message: "Activation failed before admission commit" });
    expect(f.admission().generation).toBe(1);
  }, 60_000);

  it("OME57-AS-7: GUARD, a running deployment activates a candidate without the env as before", async () => {
    const f = await fixture(undefined, {});
    await expect(f.activate(f.request)).resolves.toMatchObject({ phase: "active", committedAdmissionGeneration: 2 });
    expect(f.prepared.deploymentStop!().state().stopped).toBeNull();
  }, 60_000);
});
