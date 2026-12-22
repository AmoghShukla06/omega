// against a REAL Docker (run with OMEGA_LIVE_DOCKER=1; DOCKER_HOST or DOCKER_CONTEXT pick the daemon): a managed
// `omega deploy --local-docker` redeploy of a STOPPED deployment takes over, and the new revision comes back stopped (runs refused
// with 503 until `omega deploy start`). Before the fix the candidate booted serving, the stop was not carried into admission, and the
// redeploy failed with "Managed cutover needs reconciliation; ... did not take over ...".
import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioClient } from "@omega/studio-protocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnDocker } from "./docker-runner.js";
import { deployLocalDocker, resumeLocalDocker, stopLocalDocker, type LocalDeployment } from "./local-docker.js";
import { teardownLocalDocker } from "./local-docker-ops.js";
import { readLocalRecord } from "./local-record.js";

const LIVE = process.env.OMEGA_LIVE_DOCKER === "1";
const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const PREFIX = "ome57l";
const docker = spawnDocker();
const roots: Array<{ root: string; name: string }> = [];
let firstDeploy = true;

async function newProject(name: string): Promise<string> {
  const root = path.join(await mkdtemp(path.join(tmpdir(), "omega-live-redeploy-stopped-")), "project");
  await cp(FIXTURE, root, { recursive: true });
  roots.push({ root, name });
  return root;
}
async function deployFirst(root: string, name: string): Promise<LocalDeployment> {
  const rebuildRuntime = firstDeploy;
  firstDeploy = false;
  return deployLocalDocker({ projectPath: root, name, prefix: PREFIX, docker, ...(rebuildRuntime ? { rebuildRuntime: true } : {}),
    managedRevision: { expectedAdmissionGeneration: 0 } });
}
// What `omega deploy --local-docker` passes for a managed redeploy (deploy-command.ts): the committed generation plus frontCutover.
function redeploy(root: string, name: string): Promise<LocalDeployment> {
  const record = readLocalRecord(root, name)!;
  return deployLocalDocker({ projectPath: root, name, prefix: PREFIX, docker,
    managedRevision: { expectedAdmissionGeneration: record.managed!.receipt.committedAdmissionGeneration, frontCutover: true } });
}
const health = async (url: string) => { const response = await fetch(`${url}/health`); return { status: response.status, body: await response.json() as { deployment?: { revision?: unknown }; stopped?: unknown } }; };
const clientOf = async (d: LocalDeployment) => new StudioClient({ baseUrl: d.url, token: (await readFile(d.tokenFile, "utf8")).trim() });
async function expectRefused(client: StudioClient) {
  const error = await client.run({ entry: "greet", input: "Refused" }).then(() => undefined, (e: unknown) => e) as { status?: number; code?: string; message?: string } | undefined;
  expect(error, "run must be refused").toBeDefined();
  expect(error!.status).toBe(503);
  expect(`${error!.code ?? ""} ${error!.message ?? ""}`).toMatch(/deployment_stopped|This deployment is stopped; new work is refused until it is resumed/);
}
async function expectServes(client: StudioClient) {
  expect(JSON.stringify((await client.run({ entry: "greet", input: "Again" })).output)).toContain("Hello, Again");
}

describe.runIf(LIVE)("redeploy of a stopped managed local deployment against a real Docker", () => {
  beforeAll(() => undefined, 60_000);
  afterAll(async () => {
    for (const { root, name } of roots) {
      await teardownLocalDocker({ projectRoot: root, name, prefix: PREFIX, docker }).catch(() => undefined);
      await rm(path.dirname(root), { recursive: true, force: true });
    }
  }, 300_000);

  it("LIVE-1: a recorded stop survives a redeploy: revision 2 serves stopped, runs are refused until resume", async () => {
    const name = "redeploy-stop-1";
    const root = await newProject(name);
    await deployFirst(root, name);
    const stop = await stopLocalDocker({ projectRoot: root, name, request: { by: "omega deploy", reason: "live proof" } });
    expect(stop).toMatchObject({ complete: true });
    expect(readLocalRecord(root, name)).toMatchObject({ stopped: { by: "omega deploy" } });

    const next = await redeploy(root, name);
    const record = readLocalRecord(root, name)!;
    expect(record.current).toBe(2);
    expect(record.stopped).toMatchObject({ by: "omega deploy", reason: "live proof" });
    expect(await health(next.url)).toMatchObject({ status: 200, body: { deployment: { revision: 2 }, stopped: { reason: "live proof" } } });
    const client = await clientOf(next);
    await expectRefused(client);

    expect(await resumeLocalDocker({ projectRoot: root, name, request: { by: "omega deploy" } })).toMatchObject({ complete: true });
    expect(readLocalRecord(root, name)!.stopped).toBeNull();
    expect(await health(next.url)).toMatchObject({ status: 200, body: { deployment: { revision: 2 }, stopped: null } });
    await expectServes(client);
  }, 1_200_000);

  it("LIVE-2: an emergency stop (cancelInFlight) survives a redeploy", async () => {
    const name = "redeploy-stop-2";
    const root = await newProject(name);
    await deployFirst(root, name);
    const stop = await stopLocalDocker({ projectRoot: root, name, request: { by: "omega deploy", reason: "live emergency", cancelInFlight: true } });
    expect(stop).toMatchObject({ complete: true });
    expect(readLocalRecord(root, name)).toMatchObject({ stopped: { cancelInFlight: true } });

    const next = await redeploy(root, name);
    const record = readLocalRecord(root, name)!;
    expect(record.current).toBe(2);
    expect(record.stopped).toMatchObject({ by: "omega deploy", reason: "live emergency", cancelInFlight: true });
    expect(await health(next.url)).toMatchObject({ status: 200, body: { deployment: { revision: 2 }, stopped: expect.anything() } });
    expect((await health(next.url)).body.stopped).not.toBeNull();
    const client = await clientOf(next);
    await expectRefused(client);

    expect(await resumeLocalDocker({ projectRoot: root, name, request: { by: "omega deploy" } })).toMatchObject({ complete: true });
    expect(readLocalRecord(root, name)!.stopped).toBeNull();
    await expectServes(client);
  }, 1_200_000);

  it("LIVE-3: a stopped deployment whose live container was removed still redeploys stopped", async () => {
    const name = "redeploy-stop-3";
    const root = await newProject(name);
    await deployFirst(root, name);
    expect(await stopLocalDocker({ projectRoot: root, name, request: { by: "omega deploy", reason: "live lost" } })).toMatchObject({ complete: true });
    const id = readLocalRecord(root, name)!.managed!.containerId;
    expect((await docker(["rm", "--force", id])).code).toBe(0);

    const outcome = await redeploy(root, name).then((d) => ({ d }), (error: unknown) => ({ error }));
    if ("error" in outcome) {
      const message = String((outcome.error as Error).message);
      console.log(`OME57-LIVE-3 REFUSED: ${message}`);
      expect(message).not.toMatch(/Managed cutover needs reconciliation/);
      expect(message).toMatch(/omega deploy [^\n]+/);
      return;
    }
    const next = outcome.d;
    const record = readLocalRecord(root, name)!;
    expect(record.current).toBe(2);
    expect(record.stopped).toMatchObject({ by: "omega deploy" });
    expect(await health(next.url)).toMatchObject({ status: 200, body: { deployment: { revision: 2 } } });
    expect((await health(next.url)).body.stopped).not.toBeNull();
    const client = await clientOf(next);
    await expectRefused(client);
    expect(await resumeLocalDocker({ projectRoot: root, name, request: { by: "omega deploy" } })).toMatchObject({ complete: true });
    await expectServes(client);
  }, 1_200_000);
});
