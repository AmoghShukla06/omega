// a candidate that carries a deployment stop (a redeploy of a STOPPED deployment boots it with OMEGA_DEPLOYMENT_STOPPED=1)
// takes over admission with `carriedStop: true` while the control row stays stopped/emergency. Only the stopped/emergency refusal is lifted.
// Real SQLite StudioDevStore files, two connections on one file, revision overlap on. Synthetic values only.
//
// Every stop path (record `omega deploy stop`, Studio stop, token stop, emergency) publishes through DeploymentStopController.publish
// (packages/studio/src/deployment-stop.ts), i.e. one writeDeploymentControl row {mode, actor, reason}. The rows differ only in `mode`
// and the actor string, so one case per kind is written with the actor that kind carries.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioDevStore } from "./dev-store.js";
import { readDeploymentControl, writeDeploymentControl } from "./revision-control.js";
import { consumeAdmissionTicket, issueAdmissionTicket } from "./revision-tickets.js";

const dirs: string[] = [];
const stores: StudioDevStore[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const store of stores.splice(0).reverse()) store.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
const runtime = (revision: number, suffix = "") => ({ deploymentId: "dep-1", revision, runtimeId: `runtime-${revision}${suffix}`, incarnation: `boot-${revision}${suffix}` });
const key = (revision: number, suffix = "") => JSON.stringify(runtime(revision, suffix));
const carried = { carriedStop: true } as const;

/** Revision 1 holds admission generation 1 with a live lease; `second` is another connection on the same file. */
async function admitted() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-carried-stop-"));
  dirs.push(dir);
  const file = path.join(dir, "studio.sqlite");
  const open = async () => {
    const store = await StudioDevStore.open({ location: file });
    stores.push(store);
    return store;
  };
  const first = await open(), second = await open();
  first.revisionOwnership.register(runtime(1), 60_000);
  first.revisionOwnership.activate(runtime(1), 0, 1);
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  return { first, second };
}
const admission = (store: StudioDevStore) => store.sqlite.prepare("SELECT generation, identity FROM studio_admission WHERE deployment_id = 'dep-1'").get();
const phase = (store: StudioDevStore, identity: string) => store.sqlite.prepare("SELECT phase FROM studio_runtime_leases WHERE identity = ?").get(identity)?.phase;
const write = (store: StudioDevStore, mode: "stopped" | "emergency" | "running", expectedVersion: number, actor: string) =>
  writeDeploymentControl(store.sqlite, { deploymentId: "dep-1", runtime: runtime(1), expectedVersion, mode, actor });
const candidate = (store: StudioDevStore, election: Record<string, unknown> | undefined, revision = 2, generation = 1, sequence = 1) =>
  store.revisionOwnership.activate(runtime(revision), generation, sequence, 60_000, election);
const consume = (requestId: string, runId: string) => ({ deploymentId: "dep-1", requestId, work: { runId, attemptId: `attempt-${runId}`, request: { input: runId }, revisionDigest: "sha256:abc" } });

const kinds = [
  ["record stop", "stopped", "omega deploy"],
  ["Studio stop", "stopped", "studio:operator"],
  ["token stop", "stopped", "token:synthetic-label"],
  ["emergency stop", "emergency", "studio:operator"],
] as const;

describe("OME57-STUDIO carried stop takes over", () => {
  kinds.forEach(([label, mode, actor], index) => {
    it(`OME57-STUDIO-${index + 1}: ${label} (${mode}, ${actor}): the carrying candidate takes over, runs stay refused until running`, async () => {
      const { first, second } = await admitted();
      expect(write(first, mode, 0, actor)).toEqual({ written: true, version: 1 });
      expect(candidate(second, carried)).toBe(2);
      expect(admission(second)).toEqual({ generation: 2, identity: key(2) });
      expect(phase(second, key(1))).toBe("draining");
      expect(phase(second, key(2))).toBe("active");
      expect(second.sqlite.prepare("SELECT generation, identity FROM studio_admission_ledger WHERE deployment_id = 'dep-1' ORDER BY generation").all())
        .toEqual([{ generation: 1, identity: key(1) }, { generation: 2, identity: key(2) }]);
      // The takeover leaves the control row as it was.
      expect(readDeploymentControl(second.sqlite, "dep-1")).toMatchObject({ mode, version: 1 });
      await expect(second.revisionLedger.assertDeploymentRunning("dep-1")).rejects.toMatchObject({ code: "deployment_stopped" });
      expect(issueAdmissionTicket(second.sqlite, { deploymentId: "dep-1", requestId: "req-1", runtime: runtime(2), bodyTimeoutMs: 30_000 })).toMatchObject({ issued: true, switchGeneration: 2 });
      expect(consumeAdmissionTicket(second.sqlite, consume("req-1", "run-1"))).toEqual({ consumed: false, reason: "stopped" });
      // The start (the control row back to running) lets work through.
      expect(write(first, "running", 1, "omega deploy")).toEqual({ written: true, version: 2 });
      await expect(second.revisionLedger.assertDeploymentRunning("dep-1")).resolves.toBeUndefined();
      expect(consumeAdmissionTicket(second.sqlite, consume("req-1", "run-1"))).toMatchObject({ consumed: true });
    });
  });

  it("OME57-STUDIO-5: the ledger's ownership.activate honours carriedStop the same way", async () => {
    const { first, second } = await admitted();
    write(first, "stopped", 0, "omega deploy");
    await second.revisionLedger.ownership.register(runtime(2), 60_000);
    await expect(second.revisionLedger.ownership.activate(runtime(2), 1, 1, undefined, carried)).resolves.toBe(2);
    expect(admission(second)).toEqual({ generation: 2, identity: key(2) });
    await expect(second.revisionLedger.assertDeploymentRunning("dep-1")).rejects.toMatchObject({ code: "deployment_stopped" });
    write(first, "running", 1, "omega deploy");
    await expect(second.revisionLedger.assertDeploymentRunning("dep-1")).resolves.toBeUndefined();
  });

  it("OME57-STUDIO-6: LOST CONTAINER, predecessor lease still live: the carrying candidate takes over", async () => {
    const { first, second } = await admitted();
    write(first, "stopped", 0, "omega deploy");
    // The container is gone but its lease has not lapsed.
    expect(second.sqlite.prepare("SELECT 1 FROM studio_runtime_leases WHERE identity = ? AND expires_at > CAST(unixepoch('subsec') * 1000 AS INTEGER)").get(key(1))).toBeDefined();
    expect(candidate(second, carried)).toBe(2);
    expect(admission(second)).toEqual({ generation: 2, identity: key(2) });
  });

  it("OME57-STUDIO-7: LOST CONTAINER, predecessor lease expired: the carrying candidate takes over", async () => {
    const { first, second } = await admitted();
    write(first, "emergency", 0, "studio:operator");
    first.sqlite.prepare("UPDATE studio_runtime_leases SET expires_at = 1 WHERE identity = ?").run(key(1));
    expect(candidate(second, carried)).toBe(2);
    expect(admission(second)).toEqual({ generation: 2, identity: key(2) });
    expect(readDeploymentControl(second.sqlite, "dep-1")).toMatchObject({ mode: "emergency" });
  });
});

describe("OME57-STUDIO guards: only the stopped refusal is lifted", () => {
  for (const mode of ["stopped", "emergency"] as const) {
    it(`OME57-STUDIO-G1-${mode}: GUARD no carriedStop is still refused "Revision admission refused: stopped"`, async () => {
      const { first, second } = await admitted();
      write(first, mode, 0, "omega deploy");
      expect(() => candidate(second, undefined)).toThrow("Revision admission refused: stopped");
      expect(() => candidate(second, {})).toThrow("Revision admission refused: stopped");
      expect(admission(second)).toEqual({ generation: 1, identity: key(1) });
      expect(second.sqlite.prepare("SELECT 1 FROM studio_runtime_leases WHERE identity = ?").get(key(2))).toBeUndefined();
    });
  }

  it("OME57-STUDIO-G2: GUARD carriedStop with a foreign held barrier is refused \"generation\"", async () => {
    const { first, second } = await admitted();
    write(first, "stopped", 0, "omega deploy");
    first.sqlite.prepare("INSERT INTO studio_revision_barrier VALUES ('dep-1', 'other-switch', 7, ?, 'holding', 0)").run(key(1));
    expect(() => candidate(second, carried)).toThrow("Revision admission refused: generation");
    expect(admission(second)).toEqual({ generation: 1, identity: key(1) });
  });

  it("OME57-STUDIO-G3: GUARD carriedStop with a pending admission ticket is refused \"tickets\"", async () => {
    const { first, second } = await admitted();
    expect(issueAdmissionTicket(first.sqlite, { deploymentId: "dep-1", requestId: "req-1", runtime: runtime(1), bodyTimeoutMs: 30_000 })).toMatchObject({ issued: true });
    write(first, "stopped", 0, "omega deploy");
    expect(() => candidate(second, carried)).toThrow("Revision admission refused: tickets");
    expect(admission(second)).toEqual({ generation: 1, identity: key(1) });
  });

  it("OME57-STUDIO-G4: GUARD carriedStop with a wrong candidate sequence is refused \"Revision ownership lost\"", async () => {
    const { first, second } = await admitted();
    write(first, "stopped", 0, "omega deploy");
    expect(() => candidate(second, carried, 2, 1, 9)).toThrow("Revision ownership lost");
    expect(admission(second)).toEqual({ generation: 1, identity: key(1) });
  });

  it("OME57-STUDIO-G5: GUARD carriedStop with a wrong expectedOwner is refused \"Revision ownership lost\"", async () => {
    const { first, second } = await admitted();
    write(first, "stopped", 0, "omega deploy");
    expect(() => candidate(second, { ...carried, expectedOwner: runtime(1, "-other") })).toThrow("Revision ownership lost");
    expect(() => candidate(second, { ...carried, expectedOwner: null })).toThrow("Revision ownership lost");
    expect(admission(second)).toEqual({ generation: 1, identity: key(1) });
    // The right owner passes.
    expect(candidate(second, { ...carried, expectedOwner: runtime(1) })).toBe(2);
  });

  it("OME57-STUDIO-G6: GUARD carriedStop with a stale generation is refused \"Revision ownership lost\"", async () => {
    const { first, second } = await admitted();
    write(first, "stopped", 0, "omega deploy");
    expect(() => candidate(second, carried, 2, 0)).toThrow(/Revision (ownership lost|admission refused)/);
    expect(admission(second)).toEqual({ generation: 1, identity: key(1) });
  });

  it("OME57-STUDIO-G7: GUARD =0 (overlap off) is unchanged: a stopped deployment's election goes through with or without carriedStop", async () => {
    const { first, second } = await admitted();
    write(first, "stopped", 0, "omega deploy");
    vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "0");
    expect(candidate(second, undefined)).toBe(2);
  });

  it("OME57-STUDIO-G8: GUARD a running deployment is unaffected by carriedStop (normal cutover)", async () => {
    const { second } = await admitted();
    expect(candidate(second, carried)).toBe(2);
    await expect(second.revisionLedger.assertDeploymentRunning("dep-1")).resolves.toBeUndefined();
  });
});
