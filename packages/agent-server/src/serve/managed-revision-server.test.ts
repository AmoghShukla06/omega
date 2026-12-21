// Cloud-only: real control HTTP and SQLite authority, with serving lifecycle stubbed.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioDevStore } from "@omega/studio";
import { afterEach, expect, it, vi, beforeEach } from "vitest";
import * as revisions from "./agent-server-revision.js";
import * as serving from "./agent-server.js";
import { prepareManagedRevisionServer } from "./managed-revision-server.js";
import type { RevisionActivationReceipt, RevisionCompensationRequest } from "./revision-control.js";
import { mintRevisionControlCredential, revisionControlDigest } from "./token.js";

const NAME = "managed-compensation-fixture", BEARER = "managed-compensation-fixture-only";
const SCRATCH = fileURLToPath(new URL("../../.omega", import.meta.url));
const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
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
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

it("a managed previous controller registers compensation after its own activation", async () => {
  await mkdir(SCRATCH, { recursive: true });
  const root = await mkdtemp(path.join(SCRATCH, "managed-compensation-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const storePath = path.join(root, "studio.sqlite");
  const store = await StudioDevStore.open({ location: storePath });
  cleanups.push(() => store.close());
  const entered = deferred(), release = deferred();
  const closeServing = vi.fn(async () => undefined);
  const start = vi.spyOn(serving, "startAgentServer").mockImplementation(async (options) => {
    // Default-on: the staged start parks at its stage until the activation admits it, as the real server does.
    await (options as { readonly stage?: { codeReady(worker: never): Promise<void> } }).stage?.codeReady(undefined as never);
    entered.resolve();
    await release.promise;
    return { close: closeServing } as unknown as serving.AgentServerHandle;
  });
  const prepare = vi.spyOn(revisions, "prepareAgentServerRevision");
  const controlCredential = mintRevisionControlCredential();
  const config = { projectPath: FIXTURE, storePath, host: "127.0.0.1", port: 0, token: BEARER, getuid: () => 1000,
    env: { OMEGA_DEPLOY_NAME: NAME, OMEGA_DEPLOY_REVISION: "1",
      OMEGA_REVISION_CONTROL_DIGEST: revisionControlDigest(controlCredential) },
    revisionMode: "candidate" as const, revisionControlPort: 0, revisionAdmissionGeneration: 0 };
  const managed = prepareManagedRevisionServer(config);
  cleanups.push(() => managed.close());
  cleanups.push(() => release.resolve());
  const ready = await managed.ready();
  const prepared = prepare.mock.results[0]!.value as revisions.PreparedAgentServerRevision;
  const runtime = (await prepared.ready()).runtime!;
  const candidate = { ...runtime, revision: 2, runtimeId: "next", incarnation: "next-boot" };
  const compensation: RevisionCompensationRequest = { operationId: "replace-two", runtime, candidate, expectedAdmissionGeneration: 2 };
  const post = (action: string, request: unknown) => fetch(`http://127.0.0.1:${ready.controlPort}/revision/${action}`, {
    method: "POST", headers: { authorization: `Bearer ${controlCredential}`, "content-type": "application/json" },
    body: JSON.stringify(request), signal: AbortSignal.timeout(5_000)
  });
  // BASE has no registered route (404); the fix must refuse before serving without electing admission.
  const before = await post("compensate", compensation);
  expect(before.ok).toBe(false);
  await before.arrayBuffer();
  expect(start).toHaveBeenCalledTimes(1); // default-on: only the staged start, parked at its stage; admission is not elected (next line)
  expect(store.revisionOwnership.activeRuntime(NAME, 1)).toBeUndefined();
  const activating = post("activate", { operationId: `bootstrap-${runtime.incarnation}`, runtime, expectedAdmissionGeneration: 0 });
  void activating.catch(() => undefined);
  try {
    await entered.promise;
    const pending = await post("compensate", compensation);
    expect(pending.ok).toBe(false);
    await pending.arrayBuffer();
    expect(closeServing).not.toHaveBeenCalled();
  } finally { release.resolve(); }
  const activated = await activating;
  expect(activated.status).toBe(200);
  expect(await activated.json()).toMatchObject({ phase: "active", runtime, committedAdmissionGeneration: 1 });
  store.revisionOwnership.register(candidate, 300_000);
  store.revisionOwnership.activate(candidate, 1, 1);
  const restored = await post("compensate", compensation);
  expect(restored.status).toBe(200); // Behavioral RED on BASE: the managed controller still returns 404.
  const receipt = await restored.json();
  expect(receipt).toEqual({ protocol: 1, phase: "active", operationId: compensation.operationId, runtime, committedAdmissionGeneration: 3 });
  expect(store.revisionOwnership.activeRuntime(NAME, 1)).toEqual(runtime);
  const replay = await post("compensate", compensation);
  expect(replay.status).toBe(200);
  expect(await replay.json()).toEqual(receipt);
  // After compensation the controller's state is the compensation receipt, never the superseded activation.
  const state = await fetch(`http://127.0.0.1:${ready.controlPort}/revision/state`, {
    headers: { authorization: `Bearer ${controlCredential}` }, signal: AbortSignal.timeout(5_000)
  });
  expect(state.status).toBe(200);
  expect(await state.json()).toEqual(receipt);
  const refused = await fetch(`http://127.0.0.1:${ready.controlPort}/revision/state`, {
    headers: { authorization: `Bearer ${BEARER}` }, signal: AbortSignal.timeout(5_000)
  });
  expect(refused.status).toBe(401);
  await refused.arrayBuffer();
  expect(start).toHaveBeenCalledTimes(1);
  expect(closeServing).not.toHaveBeenCalled();

  type Compensate = (request: RevisionCompensationRequest) => Promise<RevisionActivationReceipt>;
  const seam = prepared as typeof prepared & { compensate?: Compensate };
  // BASE's only mutation is activation; the HTTP assertion above fails before reaching this fallback.
  const compensate: Compensate = seam.compensate ?? (request => prepared.activate(request));
  await expect(compensate(Object.create(compensation) as RevisionCompensationRequest)).rejects.toThrow();
  await expect(compensate({ ...compensation, candidate: { ...candidate, incarnation: "other" } })).rejects.toThrow();
  await expect(compensate({ ...compensation, expectedAdmissionGeneration: 1 })).rejects.toThrow();
  await managed.close();
  expect(closeServing).toHaveBeenCalledTimes(1);
  await expect(compensate(compensation)).rejects.toThrow();
  expect(start).toHaveBeenCalledTimes(1);

  // Admission alone is not successful activation: a serving startup failure must not enable compensation.
  // Default-on: the staged start parks first and fails only after admission enabled it (a failure at ready() would never reach admission).
  start.mockImplementationOnce(async (options) => {
    await (options as { readonly stage?: { codeReady(worker: never): Promise<void> } }).stage?.codeReady(undefined as never);
    throw new Error("Fixture serving startup failure");
  });
  const failed = revisions.prepareAgentServerRevision({ ...config, env: { OMEGA_DEPLOY_NAME: NAME, OMEGA_DEPLOY_REVISION: "3" } });
  cleanups.push(() => failed.close());
  const failedRuntime = (await failed.ready()).runtime!;
  await expect(failed.activate({ operationId: "failed-start", runtime: failedRuntime, expectedAdmissionGeneration: 3 }))
    .rejects.toMatchObject({ committedAdmissionGeneration: 4 });
  const failedSeam = failed as typeof failed & { compensate?: Compensate };
  const compensateFailed: Compensate = failedSeam.compensate ?? (request => failed.activate(request));
  await expect(compensateFailed({ ...compensation, runtime: failedRuntime, expectedAdmissionGeneration: 4 })).rejects.toThrow();
  expect(start).toHaveBeenCalledTimes(2);
});

it("keeps a candidate prepared across a transient tickets refusal and activates on retry", async () => {
  await mkdir(SCRATCH, { recursive: true });
  const root = await mkdtemp(path.join(SCRATCH, "managed-tickets-retry-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const storePath = path.join(root, "studio.sqlite");
  const store = await StudioDevStore.open({ location: storePath });
  cleanups.push(() => store.close());
  const old = { deploymentId: NAME, revision: 1, runtimeId: "old-proc", incarnation: "old-boot" };
  store.revisionOwnership.register(old, 300_000);
  store.revisionOwnership.activate(old, 0, 1);
  const issued = await store.revisionLedger.issueAdmissionTicket({
    deploymentId: NAME,
    requestId: "http-steady-ticket-1",
    runtime: old,
    bodyTimeoutMs: 300_000
  });
  expect(issued.issued).toBe(true);

  const closeServing = vi.fn(async () => undefined);
  const start = vi.spyOn(serving, "startAgentServer").mockImplementation(async (options) => {
    await (options as { readonly stage?: { codeReady(worker: never): Promise<void> } }).stage?.codeReady(undefined as never);
    return { close: closeServing } as unknown as serving.AgentServerHandle;
  });
  const prepare = vi.spyOn(revisions, "prepareAgentServerRevision");
  const controlCredential = mintRevisionControlCredential();
  const managed = prepareManagedRevisionServer({
    projectPath: FIXTURE,
    storePath,
    host: "127.0.0.1",
    port: 0,
    token: BEARER,
    getuid: () => 1000,
    env: {
      OMEGA_DEPLOY_NAME: NAME,
      OMEGA_DEPLOY_REVISION: "2",
      OMEGA_REVISION_CONTROL_DIGEST: revisionControlDigest(controlCredential)
    },
    revisionMode: "candidate",
    revisionControlPort: 0,
    revisionAdmissionGeneration: 1
  });
  cleanups.push(() => managed.close());
  const ready = await managed.ready();
  const prepared = prepare.mock.results[0]!.value as revisions.PreparedAgentServerRevision;
  const runtime = (await prepared.ready()).runtime!;
  const activation = { operationId: "cutover-tickets", runtime, expectedAdmissionGeneration: 1 };

  const postActivate = () => fetch(`http://127.0.0.1:${ready.controlPort}/revision/activate`, {
    method: "POST",
    headers: { authorization: `Bearer ${controlCredential}`, "content-type": "application/json" },
    body: JSON.stringify(activation),
    signal: AbortSignal.timeout(5_000)
  });

  const refused = await postActivate();
  expect(refused.status).toBe(409);
  expect(await refused.json()).toEqual({ error: "activation_conflict", cause: "Revision admission refused: tickets" });
  const stateAfterRefusal = await fetch(`http://127.0.0.1:${ready.controlPort}/revision/state`, {
    headers: { authorization: `Bearer ${controlCredential}` },
    signal: AbortSignal.timeout(5_000)
  });
  expect(stateAfterRefusal.status).toBe(200);
  expect(await stateAfterRefusal.json()).toMatchObject({ phase: "prepared", runtime });

  await store.revisionLedger.settleAdmissionTicket({
    deploymentId: NAME,
    requestId: "http-steady-ticket-1",
    accepted: true
  });

  const activated = await postActivate();
  expect(activated.status).toBe(200);
  expect(await activated.json()).toEqual({
    protocol: 1,
    phase: "active",
    operationId: "cutover-tickets",
    runtime,
    committedAdmissionGeneration: 2
  });
  expect(start).toHaveBeenCalledTimes(1);
});
