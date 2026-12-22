// S5b behavioral specifications. Cloud only; no executed RED/GREEN is claimed here.
// The BASE driver calls the existing parameterless API with an extra request argument.
// Missing readiness metadata uses a fixture identity so BASE reaches behavioral assertions.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as studioModule from "@omega/studio";
import { StudioDevStore, StudioWorkerHost } from "@omega/studio";
import { StudioClient } from "@omega/studio-protocol/client";
import { afterEach, describe, expect, it, vi, beforeEach } from "vitest";
import { prepareAgentServerRevision } from "./agent-server-revision.js";
import * as serving from "./agent-server.js";
import type { RevisionActivationReceipt, RevisionActivationRequest, RevisionControlRuntime } from "./revision-control.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega", import.meta.url));
const DEPLOYMENT = "acknowledged-revision-fixture";
const cleanups: Array<() => void | Promise<unknown>> = [];
// These tests pin the default-on lifecycle: the variable is unset, whatever the ambient environment holds.
beforeEach(() => { vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", undefined as unknown as string); });
afterEach(async () => {
  vi.unstubAllEnvs();
  const errors: unknown[] = [];
  for (const close of cleanups.splice(0).reverse()) {
    try { await close(); } catch (error) { errors.push(error); }
  }
  vi.restoreAllMocks();
  if (errors.length) throw new AggregateError(errors, "Fixture cleanup failed");
});
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
function admission(store: StudioDevStore) {
  return store.sqlite.prepare("SELECT generation, identity FROM studio_admission WHERE deployment_id = ?").get(DEPLOYMENT);
}
function leases(store: StudioDevStore) {
  return store.sqlite.prepare("SELECT identity, sequence, phase FROM studio_runtime_leases ORDER BY identity").all();
}
async function fixture(projectPath = FIXTURE, revision = "1") {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "revision-ack-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const location = path.join(dir, "studio.sqlite");
  const store = await StudioDevStore.open({ location });
  cleanups.push(() => store.close());
  const old = { deploymentId: DEPLOYMENT, revision: 1, runtimeId: "old-process", incarnation: "old-boot" };
  store.revisionOwnership.register(old, 300_000);
  store.revisionOwnership.activate(old, 0, 1);
  const config = {
    projectPath, storePath: location, host: "127.0.0.1", port: 0, token: "fixture-only-ack-bearer", graceMs: 8_000,
    env: { OMEGA_DEPLOY_NAME: DEPLOYMENT, OMEGA_DEPLOY_REVISION: revision }
  };
  const prepared = prepareAgentServerRevision(config);
  cleanups.push(() => prepared.close());
  const before = { admission: admission(store), leases: leases(store) };
  const ready = await prepared.ready() as { readonly runtime?: RevisionControlRuntime };
  const runtime = ready.runtime ?? { ...old, runtimeId: "base-unbound", incarnation: "base-unbound-boot" };
  const request: RevisionActivationRequest = { operationId: "cutover-one", runtime, expectedAdmissionGeneration: 1 };
  const activate = prepared.activate as unknown as (request: RevisionActivationRequest) => Promise<RevisionActivationReceipt>;
  return { store, old, prepared, ready, runtime, request, activate, before, config };
}

describe("acknowledged revision activation", () => {
  it("acknowledged activation moves admission before Studio startup", async () => {
    const server = vi.spyOn(serving, "startAgentServer"); // default-on: ready() already starts the staged server, so spy first
    const f = await fixture();
    expect({ admission: admission(f.store), leases: leases(f.store) }).toEqual(f.before);
    const startStudio = studioModule.startStudioServer;
    let atStartup: ReturnType<typeof admission>;
    vi.spyOn(studioModule, "startStudioServer").mockImplementation(async (...args) => {
      atStartup = admission(f.store);
      return startStudio(...args);
    });
    const receipt = await f.activate(f.request);
    expect(atStartup).toEqual({ generation: 2, identity: JSON.stringify(f.runtime) });
    expect(receipt).toEqual({ protocol: 1, phase: "active", runtime: f.runtime, operationId: "cutover-one", committedAdmissionGeneration: 2 });
    expect(f.runtime.runtimeId).not.toBe(f.old.runtimeId);
    expect(f.runtime.incarnation).not.toBe(f.old.incarnation);
    const handle = await server.mock.results[0]!.value as serving.AgentServerHandle;
    const client = new StudioClient({ baseUrl: handle.url, token: f.config.token });
    const run = await client.run({ entry: "wait", input: {} }, { background: true });
    expect(f.store.index.get(run.id)?.owner?.runtime).toEqual(f.runtime);
    expect(leases(f.store)).toEqual(expect.arrayContaining([
      expect.objectContaining({ identity: JSON.stringify(f.old), phase: "draining" }),
      expect.objectContaining({ identity: JSON.stringify(f.runtime), phase: "active" })
    ]));
  });

  it("identical concurrent acknowledgements activate exactly once", async () => {
    const f = await fixture();
    const entered = deferred(), release = deferred();
    // Default-on: ready() already loaded the code (staged worker start), so the held point is Studio's own startup, after admission.
    const start = studioModule.startStudioServer;
    const worker = vi.spyOn(studioModule, "startStudioServer").mockImplementation(async (...args) => {
      entered.resolve();
      await release.promise;
      return start(...args);
    });
    const first = f.activate(f.request);
    const second = f.activate({ ...f.request, runtime: { ...f.runtime } });
    const both = Promise.all([first, second]);
    void both.catch(() => undefined);
    try {
      await entered.promise;
      expect(admission(f.store)?.generation).toBe(2);
      await expect(f.activate({ ...f.request, operationId: "other-operation" })).rejects.toThrow();
    } finally { release.resolve(); }
    const [a, b] = await both;
    expect(a).toBe(b);
    expect(await f.activate(f.request)).toBe(a);
    expect(worker).toHaveBeenCalledTimes(1);
    expect(admission(f.store)?.generation).toBe(2);
    expect(leases(f.store)).toHaveLength(2);
  });

  it("a stale or different acknowledgement cannot reuse a successful activation promise", async () => {
    const f = await fixture();
    await f.activate(f.request);
    for (const request of [
      { ...f.request, operationId: "another-operation" },
      { ...f.request, expectedAdmissionGeneration: 0 },
      { ...f.request, runtime: { ...f.runtime, incarnation: "another-boot" } },
      { ...f.request, runtime: Object.create(f.runtime) as RevisionControlRuntime }
    ]) await expect(f.activate(request)).rejects.toThrow();
    const successor = { ...f.old, runtimeId: "successor", incarnation: "successor-boot" };
    f.store.revisionOwnership.register(successor, 300_000);
    f.store.revisionOwnership.activate(successor, Number(admission(f.store)!.generation), 1);
    const beforeReplay = { admission: admission(f.store), leases: leases(f.store) };
    await expect(f.activate(f.request)).rejects.toThrow();
    expect({ admission: admission(f.store), leases: leases(f.store) }).toEqual(beforeReplay);
    // Even re-admitting this exact tuple at a later generation cannot revive the old receipt.
    const sequence = Number(leases(f.store).find(row => row.identity === JSON.stringify(f.runtime))!.sequence);
    f.store.revisionOwnership.activate(f.runtime, Number(admission(f.store)!.generation), sequence);
    await expect(f.activate(f.request)).rejects.toThrow();
  });

  it("close before acknowledgement never starts serving writers", async () => {
    const f = await fixture();
    const worker = vi.spyOn(StudioWorkerHost, "start");
    const inherited = Object.create({
      get operationId() { throw new Error("Inherited acknowledgement field was read"); },
      runtime: f.runtime, expectedAdmissionGeneration: 1
    }) as RevisionActivationRequest;
    let refused = false;
    try { await f.activate(inherited); } catch { refused = true; }
    await f.prepared.close();
    await f.prepared.close();
    expect(refused).toBe(true);
    expect(worker).not.toHaveBeenCalled();
    expect({ admission: admission(f.store), leases: leases(f.store) }).toEqual(f.before);
    await expect(f.activate(f.request)).rejects.toThrow("closed");
  });

  it("stale admission failure rolls registration back without starting writers", async () => {
    const f = await fixture();
    const worker = vi.spyOn(StudioWorkerHost, "start");
    await expect(f.activate({ ...f.request, expectedAdmissionGeneration: 0 }))
      .rejects.toMatchObject({ committedAdmissionGeneration: undefined, message: "Activation failed before admission commit" });
    expect(worker).not.toHaveBeenCalled();
    expect({ admission: admission(f.store), leases: leases(f.store) }).toEqual(f.before);
  });

  it("startup failure reports committed admission without claiming a serving receipt", async () => {
    const f = await fixture();
    const worker = vi.spyOn(studioModule, "startStudioServer").mockRejectedValue(new Error("Fixture startup failure"));
    await expect(f.activate(f.request)).rejects.toMatchObject({
      committedAdmissionGeneration: 2, message: "Admission committed but not serving"
    });
    expect(admission(f.store)).toEqual({ generation: 2, identity: JSON.stringify(f.runtime) });
    await expect(f.activate(f.request)).rejects.toMatchObject({ committedAdmissionGeneration: 2 });
    expect(worker).toHaveBeenCalledTimes(1);
  });

  it("captures acknowledgement fields before awaiting and closes a pending activation", async () => {
    const f = await fixture();
    const entered = deferred(), release = deferred();
    // Default-on: ready() already loaded the code (staged worker start), so the held point is Studio's own startup, after admission.
    const start = studioModule.startStudioServer;
    const worker = vi.spyOn(studioModule, "startStudioServer").mockImplementation(async (...args) => {
      entered.resolve();
      await release.promise;
      return start(...args);
    });
    const mutable = { ...f.request, runtime: { ...f.runtime } };
    const activation = f.activate(mutable);
    void activation.catch(() => undefined);
    mutable.operationId = "mutated";
    mutable.expectedAdmissionGeneration = 0;
    mutable.runtime.incarnation = "mutated-boot";
    let closing: Promise<void> | undefined;
    try {
      await entered.promise;
      closing = f.prepared.close();
      release.resolve();
      expect(await activation).toMatchObject({ operationId: f.request.operationId, runtime: f.runtime, committedAdmissionGeneration: 2 });
      await closing;
      expect(worker).toHaveBeenCalledTimes(1);
      expect(leases(f.store).find(row => row.identity === JSON.stringify(f.runtime))?.phase).toBe("revoked");
    } finally { release.resolve(); await closing; }
  });

  it("retries pre-commit tickets refusal on the same prepared revision once pending tickets settle", async () => {
    const server = vi.spyOn(serving, "startAgentServer");
    const f = await fixture(FIXTURE, "2");
    const issued = await f.store.revisionLedger.issueAdmissionTicket({
      deploymentId: DEPLOYMENT,
      requestId: "steady-traffic-ticket-1",
      runtime: f.old,
      bodyTimeoutMs: 300_000
    });
    expect(issued.issued).toBe(true);

    const refusal = await f.activate(f.request).then(() => undefined, (error: unknown) => error);
    expect(refusal).toMatchObject({ committedAdmissionGeneration: undefined, message: "Activation failed before admission commit" });
    expect((refusal as { cause?: unknown }).cause).toBeInstanceOf(Error);
    expect(((refusal as { cause?: Error }).cause as Error).message).toBe("Revision admission refused: tickets");
    expect({ admission: admission(f.store), leases: leases(f.store) }).toEqual(f.before);

    await f.store.revisionLedger.settleAdmissionTicket({
      deploymentId: DEPLOYMENT,
      requestId: "steady-traffic-ticket-1",
      accepted: true
    });

    const receipt = await f.activate(f.request);
    expect(receipt).toEqual({
      protocol: 1,
      phase: "active",
      runtime: f.runtime,
      operationId: f.request.operationId,
      committedAdmissionGeneration: 2
    });
    expect(admission(f.store)).toEqual({ generation: 2, identity: JSON.stringify(f.runtime) });
    expect(server).toHaveBeenCalledTimes(1);
    const handle = await server.mock.results[0]!.value as serving.AgentServerHandle;
    const client = new StudioClient({ baseUrl: handle.url, token: f.config.token });
    const run = await client.run({ entry: "wait", input: {} }, { background: true });
    expect(f.store.index.get(run.id)?.owner?.runtime).toEqual(f.runtime);
  });

  it("closes cleanly without leaking admission or serving state after an unretried tickets refusal", async () => {
    const f = await fixture(FIXTURE, "2");
    const issued = await f.store.revisionLedger.issueAdmissionTicket({
      deploymentId: DEPLOYMENT,
      requestId: "steady-traffic-ticket-unretried",
      runtime: f.old,
      bodyTimeoutMs: 300_000
    });
    expect(issued.issued).toBe(true);
    await expect(f.activate(f.request)).rejects.toMatchObject({ committedAdmissionGeneration: undefined });
    await f.prepared.close();
    expect({ admission: admission(f.store), leases: leases(f.store) }).toEqual(f.before);
    await expect(f.activate(f.request)).rejects.toThrow("closed");
  });
});
