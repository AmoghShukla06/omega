import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { StudioDeploymentStop } from "./deployment-stop.js";
import { StudioReceiptLog } from "./receipts/receipt-log.js";
import { StudioDevStore } from "./store/dev-store.js";
import type { DeploymentControlWrite } from "./store/revision-control.js";
import type { RuntimeIdentity } from "./store/revision-ownership.js";

const clock = () => new Date("2025-06-01T00:00:00Z");
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
const flush = () => new Promise<void>(resolve => setImmediate(resolve));
function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

async function deployment() {
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  const workspace = fileURLToPath(new URL("../../../.omega", import.meta.url));
  await mkdir(workspace, { recursive: true });
  const dir = await mkdtemp(path.join(workspace, "stop-r3-review-b-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const location = path.join(dir, "studio.sqlite");
  const store = await StudioDevStore.open({ location, runEvents: { environment: "preview", revision: 1 } });
  cleanups.push(() => store.close());
  const ledger = store.revisionLedger;
  const owner: RuntimeIdentity = { deploymentId: "stop-r3-review-b", runtimeId: "owner", incarnation: "first-boot", revision: 1 };
  const peer = { ...owner, runtimeId: "peer" }, restarted = { ...owner, incarnation: "second-boot" };
  const activate = async (runtime: RuntimeIdentity, generation: number) => {
    await ledger.ownership.register(runtime, 300_000);
    expect(await ledger.ownership.activate(runtime, generation, 1)).toBe(generation + 1);
  };
  await activate(owner, 0);
  await activate(peer, 1);
  const open = async (runtime = owner, prepareLog?: (log: StudioReceiptLog) => void) => {
    const log = await StudioReceiptLog.open(path.join(dir, "audit.sqlite"), clock);
    prepareLog?.(log);
    const stop = StudioDeploymentStop.open(location, log, clock);
    cleanups.push(() => log.close(), () => stop.close());
    await stop.bindShared(ledger, runtime);
    return { stop, log, receipts: async (action: string) => (await log.list()).receipts.filter(receipt => receipt.action === action) };
  };
  const row = () => ledger.readDeploymentControl(owner.deploymentId);
  return { ledger, owner, peer, restarted, activate, open, row };
}

it("(B1) keeps a peer's staged run.cancel payload and id across another cancellation save", async () => {
  const d = await deployment(), a = await d.open(), b = await d.open(d.peer);
  const row = a.stop.enrollCancellation("cancelled-by-a", "operator-a");
  const staged = a.stop.recordCancellation(row, { threadId: "a-thread", status: "cancelled" });
  expect(await a.receipts("run.cancel")).toEqual([]);
  const enrolled = b.stop.enrollCancellation("cancelled-by-b", "operator-b");
  await a.stop.close();
  await d.activate(d.restarted, 2);
  const recovered = await d.open(d.restarted);
  expect(recovered.stop.pendingCancellations()).toEqual(expect.arrayContaining([staged, enrolled]));
});

it("(B1) prunes its settled cancellation without removing a peer's staged payload", async () => {
  const d = await deployment(), a = await d.open(), b = await d.open(d.peer);
  const own = b.stop.enrollCancellation("cancelled-by-b", "operator-b");
  b.stop.recordCancellation(own, { threadId: "b-thread", status: "cancelled" }, true);
  const row = a.stop.enrollCancellation("cancelled-by-a", "operator-a");
  const staged = a.stop.recordCancellation(row, { threadId: "a-thread", status: "cancelled" });
  await b.stop.stop({ by: "operator-b" });
  await a.stop.close();
  await d.activate(d.restarted, 2);
  const recovered = await d.open(d.restarted);
  expect(recovered.stop.pendingCancellations()).toEqual([staged]);
  expect(recovered.stop.enrollCancellation(own.runId, "operator-c").receiptId).not.toBe(own.receiptId);
});

it("(B2) reuses a reserved resume id at the same version after restart", async () => {
  const d = await deployment(), a = await d.open();
  await a.stop.stop({ by: "operator" });
  const writer = vi.spyOn(d.ledger, "writeDeploymentControl").mockRejectedValueOnce(new Error("connection failed before write"));
  await expect(a.stop.resume({ by: "operator", version: 1 })).rejects.toThrow("connection failed before write");
  const id = writer.mock.calls[0]![0].operationId!;
  expect(id).toEqual(expect.any(String));
  expect(await d.row()).toMatchObject({ mode: "stopped", version: 1 });
  expect(await d.ledger.readDeploymentControlWrite!(d.owner.deploymentId, id)).toBeUndefined();
  await a.stop.close();
  await d.activate(d.restarted, 2);
  const b = await d.open(d.restarted);
  expect(await b.stop.readState()).toMatchObject({ version: 1 });
  await expect(b.stop.resume({ by: "retry-operator", version: 1 })).resolves.toMatchObject({ stopped: null });
  expect(writer.mock.calls[1]![0]).toMatchObject({ operationId: id, expectedVersion: 1, actor: "retry-operator" });
  expect(await d.ledger.readDeploymentControlWrite!(d.owner.deploymentId, id)).toBe(2);
  expect(await b.receipts("deployment.resume")).toEqual([expect.objectContaining({ id, actor: "retry-operator" })]);
});

it("(B2) retains audit credit if the first CAS lands during its same-version retry", async () => {
  const d = await deployment(), a = await d.open();
  await a.stop.stop({ by: "operator" });
  const write = d.ledger.writeDeploymentControl.bind(d.ledger);
  let original!: DeploymentControlWrite;
  const writer = vi.spyOn(d.ledger, "writeDeploymentControl").mockImplementationOnce(async request => {
    original = request;
    throw new Error("response missing");
  }).mockImplementationOnce(async request => {
    expect(request.operationId).toBe(original.operationId);
    expect(await write(original)).toEqual({ written: true, version: 2 });
    return write(request);
  });
  await expect(a.stop.resume({ by: "operator", version: 1 })).rejects.toThrow("response missing");
  await expect(a.stop.resume({ by: "operator", version: 1 })).rejects.toMatchObject({ status: 409 });
  expect(writer).toHaveBeenCalledTimes(2);
  expect(await a.stop.readState()).toMatchObject({ stopped: null, version: 2 });
  await flush();
  expect((await a.receipts("deployment.resume")).map(receipt => receipt.id)).toEqual([original.operationId]);
});

it("(B3) skips a peer-lifted stop when a later stop is queued, with admission closed", async () => {
  const d = await deployment(), a = await d.open(), b = await d.open(d.peer);
  await a.stop.stop({ by: "operator", reason: "old maintenance" });
  await b.stop.resume({ by: "operator", version: 1 });
  expect(await d.row()).toMatchObject({ version: 2, mode: "running" });
  expect(a.stop.state()).toMatchObject({ stopped: { reason: "old maintenance" } });
  const refreshing = gate(), proceed = gate(), read = d.ledger.readDeploymentControl.bind(d.ledger);
  vi.spyOn(d.ledger, "readDeploymentControl").mockImplementationOnce(read).mockImplementationOnce(async id => {
    refreshing.release();
    await proceed.wait;
    return read(id);
  });
  const queuedResume = a.stop.resume({ by: "operator" });
  const queuedStop = a.stop.stop({ by: "operator", reason: "new maintenance" });
  try {
    expect(() => a.stop.admit()).toThrow();
    expect(await queuedResume).toEqual({ stopped: null });
    await Promise.race([refreshing.wait, queuedStop.then(() => { throw new Error("stop read did not pause"); })]);
    expect(a.stop.state()).toEqual({ stopped: null });
    expect(() => a.stop.admit()).toThrow();
  } finally {
    proceed.release();
    await queuedStop;
  }
  expect(await a.receipts("deployment.resume")).toHaveLength(1);
  expect(await d.row()).toMatchObject({ version: 3, mode: "stopped", reason: "new maintenance" });
});

it("(B4) coalesces reads retrying a published stop receipt after its stop call", async () => {
  const d = await deployment(), a = await d.open();
  const first = gate(), retry = gate(), append = a.log.append.bind(a.log);
  const audit = vi.spyOn(a.log, "append").mockImplementationOnce(async () => {
    await first.wait;
    throw new Error("audit offline");
  }).mockImplementationOnce(async (draft, once) => {
    await retry.wait;
    return append(draft, once);
  });
  const stopCall = a.stop.stop({ by: "operator", reason: "maintenance" });
  const rejected = expect(stopCall).rejects.toThrow("audit offline");
  try {
    await flush();
    expect(audit).toHaveBeenCalledTimes(1);
    expect(await a.stop.readState()).toMatchObject({ stopped: { reason: "maintenance" }, version: 1 });
    await flush();
    expect(audit).toHaveBeenCalledTimes(1);
    first.release();
    await rejected;
    const id = audit.mock.calls[0]![0].id;
    await Promise.all([a.stop.readState(), a.stop.readState(), a.stop.readState()]);
    await flush();
    expect(audit).toHaveBeenCalledTimes(2);
    expect(audit.mock.calls[1]![0].id).toBe(id);
    expect(await a.receipts("deployment.stop")).toEqual([]);
    retry.release();
    await flush();
    await a.stop.readState();
    await flush();
    expect(audit).toHaveBeenCalledTimes(2);
    expect((await a.receipts("deployment.stop")).map(receipt => receipt.id)).toEqual([id]);
    expect(await d.row()).toMatchObject({ mode: "stopped", version: 1 });
  } finally {
    first.release();
    retry.release();
    await rejected;
    await flush();
  }
  await a.stop.close();
  await d.activate(d.restarted, 2);
  const reopenedAudit = vi.fn();
  const b = await d.open(d.restarted, log => { vi.spyOn(log, "append").mockImplementation(reopenedAudit); });
  expect(await b.stop.readState()).toMatchObject({ stopped: { reason: "maintenance" }, version: 1 });
  await flush();
  expect(reopenedAudit).not.toHaveBeenCalled();
});

it("(B4) leaves an unpublished stop receipt reserved on a healthy read", async () => {
  const d = await deployment(), a = await d.open();
  vi.spyOn(d.ledger, "writeDeploymentControl").mockResolvedValue({ written: false, version: 0 });
  const audit = vi.spyOn(a.log, "append");
  await expect(a.stop.stop({ by: "operator" })).rejects.toMatchObject({ status: 409 });
  expect(await a.stop.readState()).toMatchObject({ stopped: { by: "operator" }, version: 0 });
  await flush();
  expect(audit).not.toHaveBeenCalled();
});

it("(F1) a same-version retry by another actor names that actor in the row write and the resume receipt", async () => {
  const d = await deployment(), a = await d.open();
  await a.stop.stop({ by: "operator" });
  const writer = vi.spyOn(d.ledger, "writeDeploymentControl").mockRejectedValueOnce(new Error("connection failed before write"));
  await expect(a.stop.resume({ by: "operator", version: 1 })).rejects.toThrow("connection failed before write");
  const id = writer.mock.calls[0]![0].operationId!;
  await expect(a.stop.resume({ by: "retry-operator", version: 1 })).resolves.toMatchObject({ stopped: null });
  expect(writer.mock.calls[1]![0]).toMatchObject({ operationId: id, expectedVersion: 1, actor: "retry-operator" });
  expect(await d.row()).toMatchObject({ mode: "running", version: 2, actor: "retry-operator" });
  expect(await a.receipts("deployment.resume")).toEqual([expect.objectContaining({ id, actor: "retry-operator" })]);
});

it("(F1) a retry by another actor whose CAS misses credits the earlier attempt's late write to the earlier actor", async () => {
  const d = await deployment(), a = await d.open();
  await a.stop.stop({ by: "operator" });
  const write = d.ledger.writeDeploymentControl.bind(d.ledger);
  let original!: DeploymentControlWrite;
  vi.spyOn(d.ledger, "writeDeploymentControl").mockImplementationOnce(async request => {
    original = request;
    throw new Error("response missing");
  }).mockImplementationOnce(async request => {
    expect(request.operationId).toBe(original.operationId);
    expect(await write(original)).toEqual({ written: true, version: 2 });
    return write(request);
  });
  await expect(a.stop.resume({ by: "operator", version: 1 })).rejects.toThrow("response missing");
  await expect(a.stop.resume({ by: "retry-operator", version: 1 })).rejects.toMatchObject({ status: 409 });
  expect(await a.stop.readState()).toMatchObject({ stopped: null, version: 2 });
  await flush();
  expect(await a.receipts("deployment.resume")).toEqual([expect.objectContaining({ id: original.operationId, actor: "operator" })]);
  expect(await d.row()).toMatchObject({ mode: "running", version: 2, actor: "operator" });
});
