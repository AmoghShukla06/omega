// CASE 2: a managed candidate revision does not write the shared run store before it is the serving revision.
// Evidence class: real SQLite store files on disk + real loopback HTTP (bootstrap serving port and both control
// endpoints), in-process. The bootstrap revision is a real, live `omega serve` (real startAgentServer, spied only to
// read its URL). NOT live Docker proof, NOT a multi-process proof.
//
// The detector is the store's durable bytes: sha256/size/mtime of `studio.sqlite` and `studio.sqlite-wal`, plus the
// set of files in the store directory (no new `-journal` etc.). The `-shm` WAL index is excluded on purpose: any
// SQLite reader (including a read-only one) updates read marks there; it carries no durable data. A quiet window of
// the live bootstrap alone is measured first so a change cannot be wrongly attributed to the candidate, and the same
// detector must observe a change after activation so it is not vacuous.
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { StudioCronStore, StudioDevStore } from "@omega/studio";
import { StudioClient } from "@omega/studio-protocol/client";
import { afterEach, expect, it, vi, beforeEach } from "vitest";
import * as serving from "../serve/agent-server.js";
import { prepareManagedRevisionServer } from "../serve/managed-revision-server.js";
import { mintRevisionControlCredential, revisionControlDigest } from "../serve/token.js";

const NAME = "a6-case2-candidate-fixture", BEARER = "a6-case2-fixture-only-bearer";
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
const pause = (ms: number) => new Promise(done => setTimeout(done, ms));

async function fingerprint(storePath: string) {
  const file = async (location: string) => {
    const [bytes, info] = await Promise.all([readFile(location), stat(location)]);
    return { sha256: createHash("sha256").update(bytes).digest("hex"), size: info.size, mtimeMs: info.mtimeMs };
  };
  return {
    files: (await readdir(path.dirname(storePath))).sort(),
    db: await file(storePath),
    wal: await file(`${storePath}-wal`)
  };
}
function leaseSequence(storePath: string, identity: unknown): number {
  const db = new DatabaseSync(storePath, { readOnly: true });
  try {
    return Number((db.prepare("SELECT sequence FROM studio_runtime_leases WHERE identity = ?").get(JSON.stringify(identity)) as { sequence: number }).sequence);
  } finally { db.close(); }
}
function readAdmission(storePath: string) {
  const db = new DatabaseSync(storePath, { readOnly: true });
  try {
    return {
      admission: db.prepare("SELECT generation, identity FROM studio_admission WHERE deployment_id = ?").get(NAME),
      leases: db.prepare("SELECT identity, phase FROM studio_runtime_leases ORDER BY identity").all(),
      runs: (db.prepare("SELECT COUNT(*) AS n FROM studio_runs").get() as { n: number }).n
    };
  } finally { db.close(); }
}

it("a prepared candidate leaves the live bootstrap's store bytes untouched until it is activated", async () => {
  await mkdir(SCRATCH, { recursive: true });
  const root = await mkdtemp(path.join(SCRATCH, "a6-case2-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const storePath = path.join(root, "studio.sqlite");
  const start = vi.spyOn(serving, "startAgentServer");
  // Pass-through spies (not stubs): a writable open by the candidate before activation is caught even if it would happen
  // to write no bytes; the candidate must use only the read-only openCandidate path.
  const writableOpen = vi.spyOn(StudioDevStore, "open");
  const candidateOpen = vi.spyOn(StudioDevStore, "openCandidate");
  const base = { projectPath: FIXTURE, storePath, host: "127.0.0.1", port: 0, token: BEARER, getuid: () => 1000, revisionControlPort: 0 };

  // 1. A live bootstrap revision creates and populates the shared store through its real serving port.
  const bootstrapCredential = mintRevisionControlCredential();
  const bootstrap = prepareManagedRevisionServer({ ...base, revisionMode: "bootstrap", revisionAdmissionGeneration: 0,
    env: { OMEGA_DEPLOY_NAME: NAME, OMEGA_DEPLOY_REVISION: "1", OMEGA_REVISION_CONTROL_DIGEST: revisionControlDigest(bootstrapCredential) } });
  cleanups.push(() => bootstrap.close());
  expect(await bootstrap.ready()).toMatchObject({ phase: "active" });
  expect(start).toHaveBeenCalledTimes(1);
  const bootstrapHandle = await start.mock.results[0]!.value as serving.AgentServerHandle;
  const client = new StudioClient({ baseUrl: bootstrapHandle.url, token: BEARER });
  const run = await client.run({ entry: "greet", input: { name: "store" } });
  expect((await client.getRun(run.id)).status).toBe("succeeded");
  const populated = readAdmission(storePath);
  expect(populated.runs).toBeGreaterThanOrEqual(1);
  expect(populated.admission).toMatchObject({ generation: 1 });
  const bootstrapIdentity = JSON.parse(String(populated.admission!.identity)) as { revision: number };
  expect(bootstrapIdentity.revision).toBe(1);

  // 2. The bootstrap has two idle writers: lease renewal (every 10s, revision-runtime.ts) and the
  // cron-process heartbeat (every 3s, studio_cron_processes). Align to a lease renewal and pause the
  // bootstrap's idle cron heartbeat across the quiet + candidate-prepare window so only candidate
  // activity could touch studio.sqlite-wal; restore it before activation.
  const renewed = leaseSequence(storePath, bootstrapIdentity);
  const deadline = Date.now() + 15_000;
  while (leaseSequence(storePath, bootstrapIdentity) === renewed && Date.now() < deadline) await pause(50);
  expect(leaseSequence(storePath, bootstrapIdentity)).toBeGreaterThan(renewed);
  const aligned = Date.now();
  const cronHeartbeat = vi.spyOn(StudioCronStore.prototype, "heartbeat").mockImplementation(() => {});
  // Quiet window: the live bootstrap alone does not change the durable bytes over a comparable interval.
  await pause(300);
  const before = await fingerprint(storePath);
  await pause(500);
  expect(await fingerprint(storePath)).toEqual(before);

  const writableOpensBefore = writableOpen.mock.calls.length;
  const candidateOpensBefore = candidateOpen.mock.calls.length;

  // 3. A candidate for revision 2 is prepared, readied and queried over its authenticated control endpoint.
  const controlCredential = mintRevisionControlCredential();
  const candidate = prepareManagedRevisionServer({ ...base, revisionMode: "candidate", revisionAdmissionGeneration: 1,
    env: { OMEGA_DEPLOY_NAME: NAME, OMEGA_DEPLOY_REVISION: "2", OMEGA_REVISION_CONTROL_DIGEST: revisionControlDigest(controlCredential) } });
  cleanups.push(() => candidate.close());
  const ready = await candidate.ready();
  expect(ready.phase).toBe("prepared");
  const control = (route: string, init: RequestInit = {}, bearer = controlCredential, timeoutMs = 5_000) =>
    fetch(`http://127.0.0.1:${ready.controlPort}/revision/${route}`, { ...init,
      headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" }, signal: AbortSignal.timeout(timeoutMs) });
  const preparedResponse = await control("ready");
  expect(preparedResponse.status).toBe(200);
  const prepared = await preparedResponse.json() as { phase: string; runtime: { deploymentId: string; revision: number } };
  expect(prepared).toMatchObject({ phase: "prepared", runtime: { deploymentId: NAME, revision: 2 } });
  const state = await control("state");
  expect(await state.json()).toMatchObject({ phase: "prepared" });
  // Refused activations (wrong credential, malformed acknowledgement) must not open a writer either.
  const wrongBearer = await control("activate", { method: "POST",
    body: JSON.stringify({ operationId: "a6-case2", runtime: prepared.runtime, expectedAdmissionGeneration: 1 }) }, BEARER);
  expect(wrongBearer.status).toBe(401);
  await wrongBearer.arrayBuffer();
  const malformed = await control("activate", { method: "POST", body: JSON.stringify({ operationId: "a6-case2" }) });
  expect(malformed.ok).toBe(false);
  await malformed.arrayBuffer();
  // The bootstrap keeps serving reads from the same store while the candidate is prepared.
  expect((await client.getRun(run.id)).status).toBe("succeeded");
  await pause(300);

  expect(Date.now() - aligned).toBeLessThan(9_000); // Still inside the renewal gap: no bootstrap write to attribute.
  expect(writableOpen.mock.calls.length).toBe(writableOpensBefore); // No writable connection for the prepared candidate.
  expect(candidateOpen.mock.calls.length).toBe(candidateOpensBefore + 1); // It did open the store, read-only.
  expect(start).toHaveBeenCalledTimes(2); // Default-on: the candidate's staged start loads its code and parks BEFORE opening the store; the asserts around this line prove it writes nothing.
  expect(start.mock.calls[1]![0]).toHaveProperty("stage");
  expect(await fingerprint(storePath)).toEqual(before);
  expect(readAdmission(storePath)).toEqual(populated);

  cronHeartbeat.mockRestore();

  // 4. Only the authenticated, exact activation elects the candidate; the same detector now sees the write.
  const activated = await control("activate", { method: "POST",
    body: JSON.stringify({ operationId: "a6-case2", runtime: prepared.runtime, expectedAdmissionGeneration: 1 }) }, controlCredential, 60_000);
  // The control endpoint answers 408 after 5s without cancelling activation (revision-control.ts:122-125); on a loaded
  // host the deployer reconciles through /revision/state, so do the same.
  let receipt: unknown = activated.status === 200 ? await activated.json() : (await activated.arrayBuffer(), undefined);
  expect([200, 408]).toContain(activated.status);
  for (const until = Date.now() + 60_000; receipt === undefined && Date.now() < until; await pause(200)) {
    const polled = await (await control("state")).json() as { phase: string };
    if (polled.phase === "active") receipt = polled;
  }
  expect(receipt).toMatchObject({ phase: "active", committedAdmissionGeneration: 2 });
  expect(start).toHaveBeenCalledTimes(2);
  expect(writableOpen.mock.calls.length).toBeGreaterThan(writableOpensBefore); // The writer appears only on activation.
  const after = await fingerprint(storePath);
  expect(after.wal.sha256 === before.wal.sha256 && after.db.sha256 === before.db.sha256).toBe(false);
  const elected = readAdmission(storePath);
  expect(elected.admission).toEqual({ generation: 2, identity: JSON.stringify(prepared.runtime) });
  expect(elected.leases).toEqual(expect.arrayContaining([expect.objectContaining({ identity: JSON.stringify(prepared.runtime), phase: "active" })]));
}, 120_000);
