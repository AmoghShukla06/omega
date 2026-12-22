// a local deployment stopped through its running server (a Studio or token stop, POST /studio/v1/deployment/stop, the
// runtime's stop state) reads as stopped on GET /studio/v1/deployments and /deployments/{name}, with who stopped it as the
// actor (named by localActorKnownName) with no trace of the stop request's free text or reason. The running deployment is a real
// omega serve (the fixture project, real SQLite store) stopped over HTTP with its bearer token; the project's record names its
// port and token file, and the mount reads that runtime stop through the deploy code's own readRuntimeStop. Only the Docker gate
// in front of it (gatedRuntimeStop: the managed boot proven, its port bound on loopback) is left out: no Docker is run.
import { writeFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readRuntimeStop } from "../deploy/local-runtime-stop.js";
import { readLocalRecord, tokenFileOf, writeLocalRecord, type LocalDeploymentRecord, type LocalRevision } from "../deploy/local-record.js";
import { startAgentServer, type AgentServerHandle } from "./agent-server.js";
import { createLocalDeploymentsMount } from "./local-deployments.js";
import type { ServeMountContext } from "./mounts/types.js";

const SCRATCH = fileURLToPath(new URL("../../.omega", import.meta.url));
const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const TOKEN = "synthetic-local-deployments-runtime-stop-token-0000";
const FREE_TEXT = "operator-qa@example.invalid", REASON = "maintenance window 88";
const ITEM_KEYS = ["currentRevision", "name", "project", "source", "status", "updatedAt", "url"];
let dir: string, root: string, live: AgentServerHandle;

function revision(n: number, createdAt: string): LocalRevision {
  return { revision: n, image: `omega-deploy-walk:r${n}`, container: `omega-deploy-walk-r${n}`, createdAt, status: "live", bundleSha256: String(n).repeat(64),
    contentSha256: "c".repeat(64) } as LocalRevision;
}

beforeAll(async () => {
  await mkdir(SCRATCH, { recursive: true });
  dir = await mkdtemp(path.join(SCRATCH, "local-deployments-runtime-stop-"));
  root = path.join(dir, "project");
  await cp(FIXTURE, root, { recursive: true });
  live = await startAgentServer({ projectPath: FIXTURE, port: 0, token: TOKEN, storePath: path.join(dir, "live.sqlite"), graceMs: 100,
    env: { ...process.env, OMEGA_RUN_SOURCE: "check", OMEGA_DEPLOYMENT_STOPPED: "" } });
  // walk: one live revision whose recorded port is the running server's; the record holds no stop.
  writeLocalRecord(root, { schema: "omega-local-deployment/1", name: "walk", prefix: "omega-deploy", port: Number(new URL(live.url).port), volume: "omega-deploy-walk-data",
    studio: true, current: 1, revisions: [revision(1, "2026-11-29T09:00:00.000Z")] } as LocalDeploymentRecord, 0);
  writeFileSync(tokenFileOf(root, "walk"), `${TOKEN}\n`, { mode: 0o600 });
}, 120_000);

afterAll(async () => {
  await live?.close();
  if (dir !== undefined) await rm(dir, { recursive: true, force: true });
});

type RuntimeStopRead = Awaited<ReturnType<typeof readRuntimeStop>>;
type Options = Parameters<typeof createLocalDeploymentsMount>[0] & { readonly runtimeStop?: (name: string, record: LocalDeploymentRecord) => Promise<RuntimeStopRead> };

/** Answers one GET through the mount itself, as the front server hands it a request it admitted. */
async function get(pathname: string, runtimeStop: Options["runtimeStop"] = (name, record) => readRuntimeStop(root, name, record.port)) {
  const options: Options = { projectRoot: root, project: () => "fixture", runtimeStop };
  const mount = createLocalDeploymentsMount(options);
  let answer: { status: number; body: unknown } | undefined;
  const context = {
    method: "GET", pathname, search: "", studioPage: false, cors: {}, tokenAccepted: true,
    sendJson: (status: number, body: unknown) => { answer = { status, body }; },
    sendError: (status: number, code: string) => { answer = { status, body: { error: { code } } }; }
  } as unknown as ServeMountContext;
  expect(mount.matches(context)).toBe(true);
  await mount.handle(context);
  expect(answer).toBeDefined();
  return answer!;
}

async function post(pathname: string, body: unknown) {
  const response = await fetch(`${live.url}${pathname}`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  expect(response.status).toBe(200);
  return await response.json() as { stopped: { by: string } | null };
}

const TOKEN_ACTOR = { actor: "token", actorDisplayName: "the deployment token (Studio or the API)" };

describe("a runtime stop on a live local deployment", { timeout: 60_000 }, () => {
  it("reads live, with the list's fields only, while the running deployment serves", async () => {
    const list = await get("/studio/v1/deployments");
    expect(list.status).toBe(200);
    expect(list.body).toMatchObject([{ name: "walk", status: "live", currentRevision: 1 }]);
    for (const item of list.body as Record<string, unknown>[]) expect(Object.keys(item).sort()).toEqual(ITEM_KEYS);
    expect((await get("/studio/v1/deployments/walk")).body).toMatchObject({ name: "walk", status: "live" });
  });

  it("a token stop (POST /deployment/stop with the deployment token) reads stopped, with the token as its actor", async () => {
    expect((await post("/deployment/stop", { reason: REASON, by: FREE_TEXT })).stopped?.by).toBe("token");
    try {
      const list = await get("/studio/v1/deployments");
      expect(list).toMatchObject({ status: 200, body: [{ name: "walk", status: "stopped", currentRevision: 1, stoppedBy: TOKEN_ACTOR }] });
      const one = await get("/studio/v1/deployments/walk");
      expect(one).toMatchObject({ status: 200, body: { name: "walk", status: "stopped", stoppedBy: TOKEN_ACTOR } });
      for (const answer of [list, one]) {
        expect(JSON.stringify(answer.body)).not.toContain(FREE_TEXT);
        expect(JSON.stringify(answer.body)).not.toContain(REASON);
        expect(JSON.stringify(answer.body)).not.toContain(TOKEN);
      }
    } finally { await post("/deployment/resume", {}); }
    expect((await get("/studio/v1/deployments/walk")).body).toMatchObject({ status: "live" });
  });

  it("a Studio stop (POST /studio/v1/deployment/stop) reads stopped, with its actor, on the list and the deployment", async () => {
    await post("/studio/v1/deployment/stop", { reason: REASON, cancelInFlight: true });
    try {
      expect(await get("/studio/v1/deployments")).toMatchObject({ status: 200, body: [{ name: "walk", status: "stopped", stoppedBy: TOKEN_ACTOR }] });
      expect(await get("/studio/v1/deployments/walk")).toMatchObject({ status: 200, body: { name: "walk", status: "stopped", stoppedBy: TOKEN_ACTOR, revisions: [{ id: 1, status: "live" }] } });
    } finally { await post("/studio/v1/deployment/resume", {}); }
  });

  it("names a signed-in user by the id the server verified, and free text as other with no name", async () => {
    const stopBy = (by: string) => async (): Promise<RuntimeStopRead> => ({ readable: true, stop: { at: "2026-11-29T12:00:00.000Z", by, reason: REASON, cancelInFlight: false } });
    expect((await get("/studio/v1/deployments/walk", stopBy("user:dana"))).body)
      .toMatchObject({ status: "stopped", stoppedBy: { actor: "user:dana", actorDisplayName: "dana (signed in, via Studio or the API)" } });
    const other = await get("/studio/v1/deployments", stopBy(FREE_TEXT));
    expect(other.body).toMatchObject([{ status: "stopped", stoppedBy: { actor: "other", actorDisplayName: null } }]);
    expect(JSON.stringify(other.body)).not.toContain(FREE_TEXT);
    expect(JSON.stringify(other.body)).not.toContain(REASON);
  });

  it("an unreadable runtime stop reads unknown (never live), and a record stop is not read from the runtime", async () => {
    expect((await get("/studio/v1/deployments/walk", async () => ({ readable: false }))).body).toMatchObject({ status: "unknown" });
    let reads = 0;
    const counted = async (): Promise<RuntimeStopRead> => { reads += 1; return { readable: true, stop: undefined }; };
    const record = readLocalRecord(root, "walk")!;
    writeLocalRecord(root, { ...record, stopped: { at: "2026-11-29T13:00:00.000Z", by: "omega deploy", cancelInFlight: false } }, record.generation ?? 0);
    try {
      const one = await get("/studio/v1/deployments/walk", counted);
      expect(one.body).toMatchObject({ status: "stopped" });
      expect(Object.hasOwn(one.body as object, "stoppedBy")).toBe(false);
      expect(reads).toBe(0);
    } finally {
      const stopped = readLocalRecord(root, "walk")!;
      writeLocalRecord(root, { ...stopped, stopped: undefined }, stopped.generation ?? 0);
    }
  });
});
