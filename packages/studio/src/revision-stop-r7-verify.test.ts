import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioDeploymentStop } from "./deployment-stop.js";
import { StudioReceiptLog } from "./receipts/receipt-log.js";
import { StudioDevStore } from "./store/dev-store.js";
import type { RuntimeIdentity } from "./store/revision-ownership.js";

const runtime: RuntimeIdentity = { deploymentId: "round-seven-verify", runtimeId: "owner", revision: 2, incarnation: "boot-1" };
const peer: RuntimeIdentity = { ...runtime, runtimeId: "peer", revision: 1 };
const operator = { by: "stop-operator", reason: "maintenance" };
const peerOperator = { by: "peer-operator", reason: "peer maintenance" };
const resumeActor = "resume-operator";
const at = "2026-11-27T00:00:00.000Z";
const emergency = { at, ...operator, cancelInFlight: true };
const plain = { at, ...operator, cancelInFlight: false };
const plainRowDetail = { reason: peerOperator.reason, cancelInFlight: false };
const refused = { status: 503, code: "deployment_stopped" };
const cleanups: Array<() => void | Promise<unknown>> = [];

interface Reservation {
  id: string;
  action: "deployment.resume";
  by: string;
  seen: number;
  detail: { reason: string; cancelInFlight: boolean; rowOnlyLift?: true };
  liftsInstance?: string;
}
interface RuntimeRecord extends Record<string, unknown> {
  stopIdentity?: { instance: string; writeId: string };
  stopReceipt?: { id: string };
  resumeReceipt?: Reservation;
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
});

async function fixture() {
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  const root = fileURLToPath(new URL("../../../.omega/", import.meta.url));
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(path.join(root, "stop-r7-verify-sqlite-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const location = path.join(dir, "studio.sqlite");
  const store = await StudioDevStore.open({ location });
  cleanups.push(() => store.close());
  const ledger = store.revisionLedger;
  await ledger.ownership.register(peer, 60_000);
  expect(await ledger.ownership.activate(peer, 0, 1)).toBe(1);
  await ledger.ownership.register(runtime, 60_000);
  expect(await ledger.ownership.activate(runtime, 1, 1)).toBe(2);
  const clock = () => new Date(at);
  const log = await StudioReceiptLog.open(path.join(dir, "audit.sqlite"), clock);
  cleanups.push(() => log.close());
  async function open(identity = runtime) {
    const stop = StudioDeploymentStop.open(location, log, clock);
    cleanups.push(() => stop.close());
    await stop.bindShared(ledger, identity);
    return stop;
  }
  return { ledger, log, location, stop: await open(), open };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
const readRow = (f: Fixture) => f.ledger.readDeploymentControl(runtime.deploymentId);
const evidence = (f: Fixture, id: string) => f.ledger.readDeploymentControlWrite!(runtime.deploymentId, id);

async function missStopCAS(f: Fixture, cancelInFlight = true) {
  const commit = f.ledger.writeDeploymentControl.bind(f.ledger);
  const write = vi.spyOn(f.ledger, "writeDeploymentControl").mockImplementation(async request => {
    expect(request).toMatchObject({ mode: cancelInFlight ? "emergency" : "stopped" });
    expect(await commit({ runtime: peer, deploymentId: peer.deploymentId, expectedVersion: request.expectedVersion,
      mode: "running", actor: peer.runtimeId })).toEqual({ written: true, version: request.expectedVersion + 1 });
    return commit(request);
  });
  try {
    await expect(f.stop.stop({ ...operator, cancelInFlight })).rejects.toMatchObject({ status: 409 });
    expect(write).toHaveBeenCalledTimes(5);
  } finally { write.mockRestore(); }
  expect(await readRow(f)).toMatchObject({ mode: "running", actor: peer.runtimeId });
  expect(f.stop.state()).toEqual({ stopped: cancelInFlight ? emergency : plain });
}

async function publishPeerStop(f: Fixture) {
  const expectedVersion = (await readRow(f))?.version ?? 0;
  expect(await f.ledger.writeDeploymentControl({ runtime: peer, deploymentId: peer.deploymentId, expectedVersion,
    mode: "stopped", actor: peerOperator.by, reason: peerOperator.reason }))
    .toEqual({ written: true, version: expectedVersion + 1 });
  return expectedVersion + 1;
}

function recordPath(f: Fixture, identity = runtime) {
  const key = createHash("sha256").update(JSON.stringify([identity.deploymentId, identity.runtimeId])).digest("hex").slice(0, 32);
  return `${f.location}.deployment-stop.runtime-${key}.json`;
}
async function snapshot(f: Fixture, identity = runtime): Promise<RuntimeRecord> {
  return JSON.parse(await readFile(recordPath(f, identity), "utf8")) as RuntimeRecord;
}
async function saveRecord(f: Fixture, saved: RuntimeRecord) {
  await writeFile(recordPath(f), JSON.stringify(saved));
}

async function restart(f: Fixture, runtimeId = runtime.runtimeId) {
  await f.stop.close();
  await f.ledger.ownership.revoke(runtime, 1);
  const identity = { ...runtime, runtimeId, incarnation: "boot-2" };
  await f.ledger.ownership.register(identity, 60_000);
  expect(await f.ledger.ownership.activate(identity, 2, 1)).toBe(3);
  return { stop: await f.open(identity), identity };
}

async function interruptResume(f: Fixture, version: number, stop = f.stop) {
  const row = await readRow(f);
  const interrupted = new Error("resume write interrupted before commit");
  const write = vi.spyOn(f.ledger, "writeDeploymentControl").mockRejectedValueOnce(interrupted);
  try {
    await expect(stop.resume({ by: resumeActor, version })).rejects.toBe(interrupted);
    expect(write).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ expectedVersion: version, mode: "running" }));
    const reserved = (await snapshot(f)).resumeReceipt!;
    expect(reserved).toMatchObject({ id: write.mock.calls[0]![0].operationId, seen: version });
    expect(await readRow(f)).toEqual(row);
    expect(await evidence(f, reserved.id)).toBeUndefined();
    expect(await f.log.get(reserved.id)).toBeUndefined();
    return reserved;
  } finally { write.mockRestore(); }
}

async function preR7Reservation(f: Fixture) {
  await missStopCAS(f);
  const seen = await publishPeerStop(f);
  await f.stop.readState();
  await f.stop.close();
  const saved = await snapshot(f);
  const reserved: Reservation = { id: randomUUID(), action: "deployment.resume", by: resumeActor, seen,
    detail: plainRowDetail, liftsInstance: saved.stopIdentity!.instance };
  // The prior release recorded the peer's plain stop as audit detail but named the local emergency as the lift target.
  await saveRecord(f, { ...saved, resumeReceipt: reserved });
  return { reserved, saved };
}

async function commitReservedResume(f: Fixture, reserved: Reservation) {
  expect(await f.ledger.writeDeploymentControl({ runtime, deploymentId: runtime.deploymentId, expectedVersion: reserved.seen,
    mode: "running", actor: reserved.by, operationId: reserved.id })).toEqual({ written: true, version: reserved.seen + 1 });
}

async function expectResumeCredit(f: Fixture, reserved: Reservation) {
  expect(await evidence(f, reserved.id)).toBe(reserved.seen + 1);
  await expect.poll(() => f.log.get(reserved.id)).toMatchObject({ action: "deployment.resume", actor: reserved.by,
    detail: { reason: reserved.detail.reason, cancelInFlight: reserved.detail.cancelInFlight } });
}

async function expectEmergencyKept(f: Fixture, reserved: Reservation, saved: RuntimeRecord, stop: StudioDeploymentStop, identity: RuntimeIdentity) {
  const state = await stop.readState();
  await expectResumeCredit(f, reserved);
  expect(state, "exact evidence credits the plain resume without lifting the stronger emergency")
    .toEqual({ stopped: emergency, version: reserved.seen + 1 });
  expect(await snapshot(f, identity)).toMatchObject({ stopIdentity: saved.stopIdentity, stopReceipt: saved.stopReceipt });
  expect(await f.log.get(saved.stopReceipt!.id)).toBeUndefined();
  await expect(stop.withAdmission(() => "admitted")).rejects.toMatchObject(refused);
}

describe("round-seven resume verification (SQLite)", () => {
  it("R7V-1: rejects a stale version after lifting only the peer row", async () => {
    const f = await fixture();
    await missStopCAS(f);
    const version = await publishPeerStop(f);
    const request = { by: resumeActor, version };
    await expect(f.stop.resume(request)).resolves.toEqual({ stopped: emergency });
    const row = await readRow(f), receipts = await f.log.list(), saved = await snapshot(f);
    expect(row).toMatchObject({ mode: "running", version: version + 1 });

    const write = vi.spyOn(f.ledger, "writeDeploymentControl");
    await expect(f.stop.resume(request)).rejects.toMatchObject({ status: 409,
      message: `The deployment control is at version ${version + 1}, not ${version}; read the deployment state and resume again` });
    expect(write).not.toHaveBeenCalled();
    expect(await readRow(f)).toEqual(row);
    expect(await f.log.list()).toEqual(receipts);
    expect(await snapshot(f)).toEqual(saved);
    expect(await f.stop.readState()).toEqual({ stopped: emergency, version: version + 1 });
    await expect(f.stop.withAdmission(() => "admitted")).rejects.toMatchObject(refused);
    await expect(f.stop.resume({ ...request, version: version + 1 })).resolves.toEqual({ stopped: null });
  });

  it("R7V-2a: a new incarnation settles a pre-R7 resume without lifting the emergency", async () => {
    const f = await fixture();
    const { reserved, saved } = await preR7Reservation(f);
    await commitReservedResume(f, reserved);
    expect(await f.log.get(reserved.id)).toBeUndefined();
    const { stop, identity } = await restart(f);
    await expectEmergencyKept(f, reserved, saved, stop, identity);
  });

  it("R7V-2b: a different runtime adopts a pre-R7 resume without lifting the emergency", async () => {
    const f = await fixture();
    const { reserved, saved } = await preR7Reservation(f);
    await commitReservedResume(f, reserved);
    expect(await f.log.get(reserved.id)).toBeUndefined();
    const { stop, identity } = await restart(f, "adopter");
    await expectEmergencyKept(f, reserved, saved, stop, identity);
  });

  it("R7V-2c: a pre-R7 CAS retry with a lost acknowledgement keeps the emergency", async () => {
    const f = await fixture();
    const { reserved, saved } = await preR7Reservation(f);
    const { stop, identity } = await restart(f);
    expect(await evidence(f, reserved.id)).toBeUndefined();
    expect((await snapshot(f, identity)).resumeReceipt).toEqual(reserved);

    const commit = f.ledger.writeDeploymentControl.bind(f.ledger);
    const lostAck = new Error("resume acknowledgement lost after commit");
    const write = vi.spyOn(f.ledger, "writeDeploymentControl").mockImplementationOnce(async request => {
      expect(request).toMatchObject({ operationId: reserved.id, expectedVersion: reserved.seen, mode: "running", actor: "retry-operator" });
      expect(await commit(request)).toEqual({ written: true, version: reserved.seen + 1 });
      throw lostAck;
    });
    try {
      await expect(stop.resume({ by: "retry-operator", version: reserved.seen })).rejects.toBe(lostAck);
      expect(write).toHaveBeenCalledTimes(1);
    } finally { write.mockRestore(); }
    await expectEmergencyKept(f, { ...reserved, by: "retry-operator" }, saved, stop, identity);
  });

  it("R7V-3: reports the published emergency before lifting the peer row and reconciles the response", async () => {
    const f = await fixture();
    const other = await f.open(peer);
    await f.stop.stop({ ...operator, cancelInFlight: true });
    const version = (await readRow(f))!.version;
    expect(await snapshot(f)).toMatchObject({ version });
    await other.resume({ by: peerOperator.by, version });
    await other.stop(peerOperator);
    expect(await readRow(f)).toMatchObject({ mode: "stopped", version: version + 2, actor: peerOperator.by });

    const before = await f.stop.readState();
    const reply = await f.stop.resume({ by: resumeActor, version: version + 2 });
    const after = await f.stop.readState();
    expect({ before, reply, after }).toEqual({
      before: { stopped: emergency, version: version + 2 },
      reply: { stopped: null },
      after: { stopped: null, version: version + 3 }
    });
  });

  it("R7V-LEGACY: a retried resume over a stopped row keeps a replacement emergency the retry did not name", async () => {
    const f = await fixture();
    await missStopCAS(f, false);
    const version = await publishPeerStop(f);
    await f.stop.close();
    const { stopIdentity, ...legacy } = await snapshot(f);
    expect(stopIdentity).toBeDefined();
    await saveRecord(f, legacy);
    const { stop, identity } = await restart(f);
    expect(stop.state()).toEqual({ stopped: plain });
    expect(await snapshot(f, identity)).not.toHaveProperty("stopIdentity");

    const reserved = await interruptResume(f, version, stop);
    expect(reserved).not.toHaveProperty("liftsInstance");
    expect(reserved.detail).toEqual(plainRowDetail);

    const write = vi.spyOn(f.ledger, "writeDeploymentControl").mockResolvedValue({ written: false, reason: "version", version });
    try {
      await expect(stop.stop({ ...operator, cancelInFlight: true })).rejects.toMatchObject({ status: 409 });
      expect(write).toHaveBeenCalledTimes(5);
      for (const [request] of write.mock.calls) expect(request).toMatchObject({ mode: "emergency", expectedVersion: version });
    } finally { write.mockRestore(); }
    const replacement = await snapshot(f, identity);
    expect(replacement).toMatchObject({ stopped: emergency, resumeReceipt: reserved });
    expect(replacement.stopIdentity).toBeDefined();
    expect(replacement).not.toHaveProperty("version");
    expect(await readRow(f)).toMatchObject({ mode: "stopped", version, actor: peerOperator.by });

    const reply = await stop.resume({ by: "retry-operator", version });
    await expectResumeCredit(f, { ...reserved, by: "retry-operator" });
    expect(await readRow(f)).toMatchObject({ mode: "running", version: version + 1 });
    expect(reply, "the retried lift covers the peer's plain stop, not the replacement emergency").toEqual({ stopped: emergency });
    expect(await stop.readState()).toEqual({ stopped: emergency, version: version + 1 });
    expect(await snapshot(f, identity)).toMatchObject({ stopIdentity: replacement.stopIdentity, stopReceipt: replacement.stopReceipt });
    await expect(stop.withAdmission(() => "admitted")).rejects.toMatchObject(refused);
  });

  it("R7V-ROWONLY-RETRY: a reserved row-only lift preserves the local stop after restart", async () => {
    for (const stopped of [emergency, plain]) {
      const f = await fixture();
      if (stopped === emergency) await missStopCAS(f);
      const version = await publishPeerStop(f);
      const reserved = await interruptResume(f, version);
      expect(reserved.detail).toEqual({ ...plainRowDetail, rowOnlyLift: true });
      expect(reserved).not.toHaveProperty("liftsInstance");
      await f.stop.close();
      if (stopped === plain) {
        // Simulate a restored identity-less stop: the retry sees a plain target but the saved lift covered only the row.
        await saveRecord(f, { ...await snapshot(f), stopped });
      }
      const { stop, identity } = await restart(f);
      expect((await snapshot(f, identity)).resumeReceipt).toEqual(reserved);

      const reply = await stop.resume({ by: "retry-operator", version });
      await expectResumeCredit(f, { ...reserved, by: "retry-operator" });
      expect(reply, "a row-only reservation cannot acquire a local target on retry").toEqual({ stopped });
      expect(await stop.readState()).toEqual({ stopped, version: version + 1 });
      await expect(stop.withAdmission(() => "admitted")).rejects.toMatchObject(refused);
    }
  });

  it("R7V-ROWONLY-AUDIT: credits the row-only lift without exposing its reservation flag in the receipt", async () => {
    const f = await fixture();
    await missStopCAS(f);
    const version = await publishPeerStop(f);
    const reserved = await interruptResume(f, version);
    expect(reserved.detail.rowOnlyLift).toBe(true);
    await expect(f.stop.resume({ by: resumeActor, version })).resolves.toEqual({ stopped: emergency });
    await expectResumeCredit(f, reserved);
    expect((await f.log.get(reserved.id))?.detail).toEqual(plainRowDetail);
  });
});

describe("retried resume actor and cleared stop detail (SQLite)", () => {
  it("a retried legacy lift that clears a newer local stop names the retrying actor and the stop it cleared", async () => {
    const f = await fixture();
    await missStopCAS(f, false);
    const version = (await readRow(f))!.version;
    await f.stop.close();
    const { stopIdentity, ...legacy } = await snapshot(f);
    expect(stopIdentity).toBeDefined();
    await saveRecord(f, legacy);
    const { stop, identity } = await restart(f);
    expect(stop.state()).toEqual({ stopped: plain });

    const reserved = await interruptResume(f, version, stop);
    expect(reserved).not.toHaveProperty("liftsInstance");
    expect(reserved.detail).toEqual({ reason: "maintenance", cancelInFlight: false });

    const write = vi.spyOn(f.ledger, "writeDeploymentControl").mockResolvedValue({ written: false, reason: "version", version });
    try {
      await expect(stop.stop({ by: "escalation-operator", reason: "incident", cancelInFlight: true })).rejects.toMatchObject({ status: 409 });
      expect((await snapshot(f, identity)).resumeReceipt).toEqual(reserved);
    } finally { write.mockRestore(); }

    await expect(stop.resume({ by: "retry-operator", version })).resolves.toEqual({ stopped: null });
    expect(await evidence(f, reserved.id)).toBe(version + 1);
    await expect.poll(() => f.log.get(reserved.id)).toMatchObject({
      action: "deployment.resume", actor: "retry-operator", detail: { reason: "incident", cancelInFlight: true }
    });
    expect(await readRow(f)).toMatchObject({ mode: "running", version: version + 1, actor: "retry-operator" });
  });
});
