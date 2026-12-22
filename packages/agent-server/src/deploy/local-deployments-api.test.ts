// The read-only local deployments API on `omega serve`: GET /studio/v1/deployments, /deployments/{name} and
// /deployments/{name}/events answer from the project's local Docker deployment records (.omega/deploy/local/<name>/deployment.json)
// through the real front server, with the bearer check the runs routes use. The records are written by the record writer
// itself (which appends the audit events) or as a raw record from before events; no Docker is run.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkResponse, type StudioJsonSchema } from "@omega/studio-protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startAgentServer, type AgentServerHandle } from "../serve/agent-server.js";
import { mintServeToken } from "../serve/token.js";
import { readLocalRecord, recordDirectory, tokenFileOf, writeLocalRecord, type LocalDeploymentRecord, type LocalRevision } from "./local-record.js";

const SCRATCH = fileURLToPath(new URL("../../.omega", import.meta.url));
const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const ENV_VALUE = "env-value-7f3a9c1e5b2d", RELEASE_SECRET = "release-secret-41d8e6", DEPLOY_TOKEN = `deploy-token-${"k".repeat(30)}`;
const STOP_BY = "operator-qa@example.invalid", STOP_REASON = "maintenance window 77";
let dir: string, root: string, token: string, handle: AgentServerHandle;
const bodies: string[] = [];

function revision(n: number, status: LocalRevision["status"], createdAt: string): LocalRevision {
  return { revision: n, image: `omega-deploy-alpha:r${n}`, container: `omega-deploy-alpha-r${n}`, createdAt, status, bundleSha256: String(n).repeat(64), contentSha256: "c".repeat(64),
    environment: { env: { ALPHA_API_KEY: ENV_VALUE }, secrets: ["ALPHA_SECRET"] } } as LocalRevision;
}

function write(record: Omit<LocalDeploymentRecord, "schema" | "name" | "prefix" | "port" | "volume" | "studio">): void {
  const generation = readLocalRecord(root, "alpha")?.generation ?? 0;
  writeLocalRecord(root, { schema: "omega-local-deployment/1", name: "alpha", prefix: "omega-deploy", port: 18761, volume: "omega-deploy-alpha-data", studio: true,
    release: { command: `echo ${RELEASE_SECRET}`, timeoutS: 60, recordedAt: "2026-11-29T08:00:00.000Z" }, ...record } as LocalDeploymentRecord, generation);
}

async function get(pathname: string, headers: Record<string, string> = { authorization: `Bearer ${token}` }, method = "GET") {
  const response = await fetch(`${handle.url}${pathname}`, { method, headers });
  const text = await response.text();
  bodies.push(text);
  return { status: response.status, body: text === "" ? undefined : JSON.parse(text) as unknown, challenge: response.headers.get("www-authenticate") };
}

beforeAll(async () => {
  await mkdir(SCRATCH, { recursive: true });
  dir = await mkdtemp(path.join(SCRATCH, "local-deployments-api-"));
  root = path.join(dir, "project");
  await cp(FIXTURE, root, { recursive: true });
  // alpha: two revisions through the writer (each write appends its audit event), then a stop.
  write({ current: 1, revisions: [revision(1, "live", "2026-11-29T09:00:00.000Z")] });
  write({ current: 2, revisions: [revision(1, "replaced", "2026-11-29T09:00:00.000Z"), revision(2, "live", "2026-11-29T10:00:00.000Z")] });
  write({ current: 2, revisions: [revision(1, "replaced", "2026-11-29T09:00:00.000Z"), revision(2, "live", "2026-11-29T10:00:00.000Z")],
    stopped: { at: "2026-11-29T11:00:00.000Z", by: STOP_BY, reason: STOP_REASON, cancelInFlight: false } });
  writeFileSync(tokenFileOf(root, "alpha"), `${DEPLOY_TOKEN}\n`, { mode: 0o600 });
  // beta: a record written before records kept events; its one revision failed and none is live.
  mkdirSync(recordDirectory(root, "beta"), { recursive: true });
  writeFileSync(path.join(recordDirectory(root, "beta"), "deployment.json"), JSON.stringify({ schema: "omega-local-deployment/1", name: "beta", prefix: "omega-deploy", port: 18771,
    volume: "omega-deploy-beta-data", studio: true, current: null, revisions: [{ revision: 1, image: "omega-deploy-beta:r1", container: "omega-deploy-beta-r1",
      createdAt: "2026-11-28T12:00:00.000Z", status: "failed", failure: "health check failed", bundleSha256: "b".repeat(64), contentSha256: "c".repeat(64) }] }));
  // broken: an unreadable record is left out of the list and answers as an unknown name.
  mkdirSync(recordDirectory(root, "broken"), { recursive: true });
  writeFileSync(path.join(recordDirectory(root, "broken"), "deployment.json"), "{ not json");
  token = mintServeToken();
  handle = await startAgentServer({ projectPath: root, port: 0, token, storePath: path.join(dir, "serve.sqlite") });
}, 120_000);

afterAll(async () => {
  await handle?.close();
  if (dir !== undefined) await rm(dir, { recursive: true, force: true });
});

const alphaEvents = () => readLocalRecord(root, "alpha")!.events!;

describe("local deployments API on omega serve", { timeout: 60_000 }, () => {
  it("GET /studio/v1/deployments lists every readable local record with its recorded state, sorted by name", async () => {
    const expected = [
      { name: "alpha", source: "local-docker", status: "stopped", url: "http://127.0.0.1:18761", currentRevision: 2, updatedAt: alphaEvents().at(-1)!.at, project: "serve-fixture" },
      { name: "beta", source: "local-docker", status: "failed", url: "http://127.0.0.1:18771", currentRevision: null, updatedAt: "2026-11-28T12:00:00.000Z", project: "serve-fixture" }
    ];
    const filtered = await get("/studio/v1/deployments?source=local-docker");
    expect(filtered.status).toBe(200);
    expect(filtered.body).toEqual(expected);
    for (const item of filtered.body as Record<string, unknown>[]) expect(Object.keys(item).sort()).toEqual(["currentRevision", "name", "project", "source", "status", "updatedAt", "url"]);
    expect(await get("/studio/v1/deployments")).toMatchObject({ status: 200, body: expected });
    expect(await get("/studio/v1/deployments?source=managed")).toMatchObject({ status: 400, body: { error: { code: "invalid_request", details: { field: "source" } } } });
    expect(await get("/studio/v1/deployments?cursor=1")).toMatchObject({ status: 400, body: { error: { code: "invalid_request", details: { field: "cursor" } } } });
  });

  it("GET /studio/v1/deployments/{name} answers the list fields and the revisions, newest first, with nothing else", async () => {
    const alpha = await get("/studio/v1/deployments/alpha");
    expect(alpha.status).toBe(200);
    expect(alpha.body).toEqual({ name: "alpha", source: "local-docker", status: "stopped", url: "http://127.0.0.1:18761", currentRevision: 2,
      updatedAt: alphaEvents().at(-1)!.at, project: "serve-fixture", revisions: [
        { id: 2, createdAt: "2026-11-29T10:00:00.000Z", status: "live", image: "omega-deploy-alpha:r2" },
        { id: 1, createdAt: "2026-11-29T09:00:00.000Z", status: "replaced", image: "omega-deploy-alpha:r1" }
      ] });
    expect(await get("/studio/v1/deployments/beta")).toMatchObject({ status: 200, body: { status: "failed", currentRevision: null,
      revisions: [{ id: 1, createdAt: "2026-11-28T12:00:00.000Z", status: "failed", image: "omega-deploy-beta:r1" }] } });
  });

  it("GET /studio/v1/deployments/{name}/events pages the audit events newest first with total and nextOffset", async () => {
    const all = await get("/studio/v1/deployments/alpha/events");
    expect(all.status).toBe(200);
    const events = [...alphaEvents()].reverse();
    expect(events.map((event) => event.action)).toEqual(["deployment.stopped", "deployment.revision_live", "deployment.revision_live"]);
    expect(all.body).toEqual({ total: 3, nextOffset: null, events: [
      { at: events[0]!.at, kind: "deployment.stopped", message: "Deployment stopped at revision 2.", actor: "other", actorDisplayName: null },
      { at: events[1]!.at, kind: "deployment.revision_live", message: "Revision 2 went live after revision 1." },
      { at: events[2]!.at, kind: "deployment.revision_live", message: "Revision 1 went live." }
    ] });
    const first = await get("/studio/v1/deployments/alpha/events?limit=2");
    expect(first.body).toEqual({ total: 3, nextOffset: 2, events: (all.body as { events: unknown[] }).events.slice(0, 2) });
    const second = await get("/studio/v1/deployments/alpha/events?limit=2&offset=2");
    expect(second.body).toEqual({ total: 3, nextOffset: null, events: (all.body as { events: unknown[] }).events.slice(2) });
    expect((await get("/studio/v1/deployments/alpha/events?offset=3")).body).toEqual({ total: 3, nextOffset: null, events: [] });
    expect(await get("/studio/v1/deployments/beta/events")).toMatchObject({ status: 200, body: { total: 1, nextOffset: null,
      events: [{ at: "2026-11-28T12:00:00.000Z", kind: "deployment.revision_failed", message: "Revision 1 failed." }] } });
    for (const query of ["limit=0", "limit=1001", "limit=two", "offset=-1"]) {
      expect(await get(`/studio/v1/deployments/alpha/events?${query}`), query).toMatchObject({ status: 400, body: { error: { code: "invalid_request" } } });
    }
    expect(await get("/studio/v1/deployments/alpha/events?cursor=x")).toMatchObject({ status: 400, body: { error: { details: { field: "cursor" } } } });
  });

  it("answers 404 not_found for an unknown, unreadable or malformed name on both name routes", async () => {
    for (const name of ["missing", "broken", "ALPHA", "..%2F..%2Fetc", "%2E%2E", "a".repeat(41)]) {
      for (const suffix of ["", "/events"]) {
        const answer = await get(`/studio/v1/deployments/${name}${suffix}`);
        expect(answer, `${name}${suffix}`).toMatchObject({ status: 404, body: { error: { code: "not_found" } } });
      }
    }
  });

  it("refuses a request without the bearer token, or with another one, exactly as the runs list does", async () => {
    for (const headers of [{}, { authorization: "Bearer not-the-token" }] as Record<string, string>[]) {
      const runs = await get("/studio/v1/runs", headers);
      expect(runs.status).toBe(401);
      for (const pathname of ["/studio/v1/deployments", "/studio/v1/deployments/alpha", "/studio/v1/deployments/alpha/events"]) {
        const answer = await get(pathname, headers);
        expect(answer, pathname).toEqual(runs);
      }
    }
  });

  it("is read-only: a write to the deployments paths changes nothing", async () => {
    const before = readFileSync(path.join(recordDirectory(root, "alpha"), "deployment.json"), "utf8");
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const answer = await get("/studio/v1/deployments/alpha", { authorization: `Bearer ${token}`, "content-type": "application/json" }, method);
      expect(answer.status, method).toBeGreaterThanOrEqual(400);
    }
    expect(readFileSync(path.join(recordDirectory(root, "alpha"), "deployment.json"), "utf8")).toBe(before);
  });

  it("names an actor Omega records in plain words and shows free-text actors as other, from the actor alone", async () => {
    mkdirSync(recordDirectory(root, "gamma"), { recursive: true });
    writeFileSync(path.join(recordDirectory(root, "gamma"), "deployment.json"), JSON.stringify({ schema: "omega-local-deployment/1", name: "gamma", prefix: "omega-deploy", port: 18781,
      volume: "omega-deploy-gamma-data", studio: true, current: 1, revisions: [{ revision: 1, image: "omega-deploy-gamma:r1", container: "omega-deploy-gamma-r1",
        createdAt: "2026-11-29T12:00:00.000Z", status: "live", bundleSha256: "g".repeat(64), contentSha256: "c".repeat(64) }],
      events: [
        { seq: 1, at: "2026-11-29T12:00:05.000Z", action: "deployment.revision_live", outcome: "succeeded", operation: "deploy", revision: 1, previousRevision: null,
          actor: "omega deploy", actorDisplayName: "a stored name the API does not use" },
        { seq: 2, at: "2026-11-29T12:10:00.000Z", action: "deployment.stopped", outcome: "succeeded", operation: "stop", revision: 1, previousRevision: null,
          actor: "studio-operator", actorDisplayName: "studio-operator" },
        { seq: 3, at: "2026-11-29T12:20:00.000Z", action: "deployment.started", outcome: "succeeded", operation: "start", revision: 1, previousRevision: null,
          actor: "user:dana" },
        { seq: 4, at: "2026-11-29T12:30:00.000Z", action: "deployment.stopped", outcome: "succeeded", operation: "stop", revision: 1, previousRevision: null,
          actor: "token" }
      ] }));
    expect(await get("/studio/v1/deployments/gamma/events")).toEqual({ status: 200, challenge: null, body: { total: 4, nextOffset: null, events: [
      { at: "2026-11-29T12:30:00.000Z", kind: "deployment.stopped", message: "Deployment stopped at revision 1.", actor: "token", actorDisplayName: "the deployment token (Studio or the API)" },
      { at: "2026-11-29T12:20:00.000Z", kind: "deployment.started", message: "Deployment started at revision 1.", actor: "user:dana", actorDisplayName: "dana (signed in, via Studio or the API)" },
      { at: "2026-11-29T12:10:00.000Z", kind: "deployment.stopped", message: "Deployment stopped at revision 1.", actor: "other", actorDisplayName: null },
      { at: "2026-11-29T12:00:05.000Z", kind: "deployment.revision_live", message: "Revision 1 went live.", actor: "omega deploy", actorDisplayName: "omega deploy (the command line)" }
    ] } });
  });

  it("shows a stop request's free-text by as other, so the stopper's address stays out of every body", async () => {
    const page = await get("/studio/v1/deployments/alpha/events?limit=1");
    expect(page.body).toEqual({ total: 3, nextOffset: 1, events: [
      { at: alphaEvents().at(-1)!.at, kind: "deployment.stopped", message: "Deployment stopped at revision 2.", actor: "other", actorDisplayName: null }
    ] });
    expect(JSON.stringify(page.body).includes(STOP_BY)).toBe(false);
  });

  it("answers each read with a body the served OpenAPI document accepts (the shape suite has no record to read on its fixture)", async () => {
    const headers = { authorization: `Bearer ${token}` };
    const document = await (await fetch(`${handle.url}/studio/v1/openapi.json`, { headers })).json() as StudioJsonSchema;
    for (const pathname of ["/studio/v1/deployments", "/studio/v1/deployments/alpha", "/studio/v1/deployments/beta", "/studio/v1/deployments/alpha/events?limit=1"]) {
      const response = await fetch(`${handle.url}${pathname}`, { headers });
      const { violations } = checkResponse(document, "get", pathname, response.status, response.headers.get("content-type") ?? "", await response.text());
      expect({ pathname, status: response.status, violations }).toEqual({ pathname, status: 200, violations: [] });
    }
  });

  it("puts no env value, token, release command, stop text or host path in any body", async () => {
    await get("/studio/v1/deployments");
    await get("/studio/v1/deployments/alpha");
    await get("/studio/v1/deployments/alpha/events");
    expect(bodies.length).toBeGreaterThan(10);
    const all = bodies.join("\n");
    for (const secret of [ENV_VALUE, "ALPHA_API_KEY", "ALPHA_SECRET", RELEASE_SECRET, DEPLOY_TOKEN, token, STOP_BY, STOP_REASON, root, dir, ".omega/deploy", "deployment.json", "omega-deploy-alpha-r1", "omega-deploy-alpha-data"]) {
      expect(all.includes(secret), secret).toBe(false);
    }
  });
});
