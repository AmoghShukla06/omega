// Real front, private Studio listener, worker and SQLite; deterministic fixture, no providers.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioDevStore } from "@omega/studio";
import { StudioClient } from "@omega/studio-protocol/client";
import { afterEach, expect, it } from "vitest";
import { startAgentServer, type AgentServerOptions } from "./agent-server.js";
import { startsRun } from "./front-server.js";
import { serveActionOf } from "./auth/actions.js";
import { serveTokenDigest } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-deployment-stop-http-token-00000000";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function fixture() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "deployment-stop-http-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const storePath = path.join(dir, "runs.sqlite");
  const seed = await StudioDevStore.open({ location: storePath });
  try {
    const at = "2026-01-01T00:00:00.000Z";
    seed.threads.create({ id: "thread", entryId: "greet", name: "fixture", metadata: {}, createdAt: at, updatedAt: at });
  } finally { seed.close(); }
  async function start(options: Pick<AgentServerOptions, "env" | "auth" | "authenticate" | "platformCredentialDigest"> = {}) {
    const server = await startAgentServer({
      projectPath: FIXTURE, port: 0, token: TOKEN, storePath, graceMs: 100,
      ...options, env: { ...process.env, OMEGA_RUN_SOURCE: "check", OMEGA_DEPLOYMENT_STOPPED: "", ...options.env }
    });
    cleanups.push(() => server.close());
    const request = (pathname: string, body?: unknown, authorization: string | null = `Bearer ${TOKEN}`, extra: Record<string, string> = {}) => fetch(server.url + pathname, {
      method: body === undefined ? "GET" : "POST",
      headers: { ...(authorization === null ? {} : { authorization }), "content-type": "application/json", ...extra },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    return { server, request, client: new StudioClient({ baseUrl: server.url, token: TOKEN }) };
  }
  return { start };
}

it("classifies deployment operations without treating stop or resume as new work", () => {
  for (const [id, method, path, action] of [
    ["stopDeployment", "POST", "/deployment/stop", "update"],
    ["resumeDeployment", "POST", "/deployment/resume", "update"],
    ["getDeploymentStop", "GET", "/deployment/stop", "read"]
  ]) {
    expect(serveActionOf(id!)).toEqual({ resource: "deployment", action });
    expect(startsRun(method!, path!)).toBe(false);
    expect(startsRun(method!, `/studio/v1${path}`)).toBe(false);
  }
});

it("stops new thread work, preserves reads and health, attributes the actor, and resumes", async () => {
  const f = await (await fixture()).start();
  const before = await f.client.run({ entry: "greet", input: "Before" });
  const stopped = await f.request("/deployment/stop", { reason: "maintenance", cancelInFlight: true, by: "body-actor" }, undefined, { "x-omega-actor": "header-actor" });
  expect(stopped.status).toBe(200);
  const state = await stopped.json();
  const operator = { kind: "operator", display: "operator key" };
  const control = { schema: "omega.run-control/v1", scope: "deployment", target: "local", actor: operator };
  expect(state).toEqual({ stopped: { at: expect.any(String), by: "token", reason: "maintenance", cancelInFlight: true },
    control: { ...control, action: "emergency_stop", reason: "maintenance", at: state.stopped.at, result: { status: "applied" }, version: 1 } });
  expect(new Date(state.stopped.at).toISOString()).toBe(state.stopped.at);
  const runsBefore = await (await f.request("/studio/v1/runs")).json();
  const refused = await f.request("/studio/v1/threads/thread/runs", { input: "Refused" });
  expect(refused.status).toBe(503);
  expect((await refused.json()).error.code).toBe("deployment_stopped");
  expect(refused.headers.get("retry-after")).toBeNull();
  expect(await (await f.request("/studio/v1/runs")).json()).toEqual(runsBefore);
  for (const pathname of ["/studio/v1/threads/thread", "/studio/v1/threads/thread/runs", `/studio/v1/runs/${before.id}`]) {
    expect((await f.request(pathname)).status).toBe(200);
  }
  const health = await f.request("/health", undefined, null);
  expect(health.status).toBe(200);
  expect((await health.json()).stopped).toEqual({ at: state.stopped.at, reason: "maintenance" });
  expect(await (await f.request("/deployment/stop")).json()).toEqual(state);
  expect(await (await f.request("/studio/v1/deployment/stop")).json()).toEqual(state);
  expect(await (await f.request("/deployment/stop", { reason: "second" })).json())
    .toEqual({ stopped: state.stopped, control: { ...control, action: "stop", reason: "second", at: state.stopped.at, result: { status: "noop" }, version: 1 } });
  const resumed = await f.request("/deployment/resume", {});
  expect(resumed.status).toBe(200);
  expect(await resumed.json()).toEqual({ stopped: null, control: { ...control, action: "resume", at: expect.any(String), result: { status: "applied" }, version: 2 } });
  expect(await (await f.request("/deployment/resume", {})).json())
    .toEqual({ stopped: null, control: { ...control, action: "resume", at: expect.any(String), result: { status: "noop" }, version: 2 } });
  expect((await (await f.request("/health", undefined, null)).json()).stopped).toBeNull();
  const run = await f.request("/studio/v1/threads/thread/runs", { input: "After" });
  expect(run.status).toBe(200);
  expect((await run.json()).status).toBe("succeeded");
}, 60_000);

it("requires the deployment bearer for both paths and leaves state unchanged on refusal", async () => {
  const f = await (await fixture()).start();
  for (const prefix of ["", "/studio/v1"]) {
    for (const authorization of [null, "Bearer synthetic-wrong-deployment-token"]) {
      expect((await f.request(`${prefix}/deployment/stop`, { reason: "refused" }, authorization)).status).toBe(401);
      expect((await f.request(`${prefix}/deployment/stop`, undefined, authorization)).status).toBe(401);
    }
  }
  expect(await (await f.request("/deployment/stop")).json()).toEqual({ stopped: null });
  const state = await (await f.request("/deployment/stop", {})).json();
  for (const prefix of ["", "/studio/v1"]) expect((await f.request(`${prefix}/deployment/resume`, {}, null)).status).toBe(401);
  expect(await (await f.request("/deployment/stop")).json()).toEqual(state);
}, 60_000);

it("honors deployment:update denial for stop and resume while permitting deployment:read", async () => {
  const f = await (await fixture()).start({ auth: { "deployment:update": () => ({ allow: false, status: 403, reason: "Operator required" }) } });
  for (const prefix of ["", "/studio/v1"]) {
    for (const verb of ["stop", "resume"]) expect((await f.request(`${prefix}/deployment/${verb}`, {})).status).toBe(403);
  }
  expect(await (await f.request("/deployment/stop")).json()).toEqual({ stopped: null });
}, 60_000);

const PLATFORM = "synthetic-deployment-stop-platform-credential-0";
const SERVICE = { "x-omega-platform-authorization": `Bearer ${PLATFORM}` };

it("stop and resume are the operator's: a project user is refused, the service identity is not, and neither's body or header actor is trusted, with independently restricted reads", async () => {
  let denyRead = false;
  const f = await (await fixture()).start({
    platformCredentialDigest: serveTokenDigest(PLATFORM),
    authenticate: ({ headers }) => headers["x-omega-project-authorization"] === "Bearer operator" ? { kind: "user", id: "operator", attributes: { private: "not-public" } } : null,
    auth: { "deployment:read": () => denyRead ? { allow: false, status: 403, reason: "No read" } : { allow: true } }
  });
  const asUser = { "x-omega-project-authorization": "Bearer operator" };
  const refused = await f.request("/studio/v1/deployment/stop", { by: "body-actor" }, undefined, { ...asUser, "x-omega-actor": "header-actor" });
  expect(refused.status).toBe(403);
  expect((await refused.json()).error).toEqual({ code: "forbidden", message: "Only the deployment's operator can do this; app users cannot." });
  expect((await f.request("/studio/v1/deployment/resume", {}, undefined, asUser)).status).toBe(403);
  expect(await (await f.request("/studio/v1/deployment/stop", undefined, undefined, asUser)).json()).toEqual({ stopped: null });
  const stopped = await f.request("/studio/v1/deployment/stop", { by: "body-actor" }, undefined, { ...SERVICE, "x-omega-actor": "header-actor" });
  expect(stopped.status).toBe(200);
  const state = await stopped.json();
  expect(state.stopped.by).not.toMatch(/body-actor|header-actor/);
  const health = await f.request("/health", undefined, null);
  expect(health.status).toBe(200);
  expect((await health.json()).stopped).toEqual({ at: state.stopped.at });
  denyRead = true;
  for (const prefix of ["", "/studio/v1"]) expect((await f.request(`${prefix}/deployment/stop`, undefined, undefined, SERVICE)).status).toBe(403);
  expect((await f.request("/studio/v1/deployment/resume", {}, undefined, SERVICE)).status).toBe(200);
}, 60_000);

it("rejects invalid stop inputs before state changes and accepts the printable reason boundary", async () => {
  const f = await (await fixture()).start();
  for (const body of [{ reason: "x".repeat(281) }, { reason: "line\nbreak" }, { reason: "hidden​text" }, { reason: 1 }, { cancelInFlight: "true" }, [], null]) {
    const response = await f.request("/deployment/stop", body);
    expect(response.status).toBe(400);
    expect((await response.json()).error.code).toBe("invalid_request");
    expect(await (await f.request("/deployment/stop")).json()).toEqual({ stopped: null });
  }
  expect((await f.request("/deployment/stop", { reason: "x".repeat(280) })).status).toBe(200);
}, 60_000);

it.each(["1", "true"])("starts stopped for OMEGA_DEPLOYMENT_STOPPED=%s before the first request", async (value) => {
  const f = await (await fixture()).start({ env: { OMEGA_DEPLOYMENT_STOPPED: value } });
  const health = await f.request("/health", undefined, null);
  expect(health.status).toBe(200);
  expect((await health.json()).stopped).toEqual({ at: expect.any(String), reason: "started stopped" });
  const refused = await f.request("/studio/v1/threads/thread/runs", { input: "Refused" });
  expect(refused.status).toBe(503);
  expect((await refused.json()).error.code).toBe("deployment_stopped");
}, 60_000);

it("rejects unsupported nonempty start-stopped values", async () => {
  const f = await fixture();
  for (const value of ["bogus", "0", "false", "TRUE", " "]) {
    await expect(f.start({ env: { OMEGA_DEPLOYMENT_STOPPED: value } })).rejects.toThrow(/OMEGA_DEPLOYMENT_STOPPED.*1.*true/);
  }
}, 60_000);

it("preserves the full state across restart and keeps stop/resume available while draining", async () => {
  const fixtureState = await fixture();
  const first = await fixtureState.start();
  const state = await (await first.request("/deployment/stop", { reason: "durable", cancelInFlight: true })).json();
  await first.server.close();
  const second = await fixtureState.start();
  expect(await (await second.request("/deployment/stop")).json()).toEqual({ stopped: state.stopped });
  const refused = await second.request("/studio/v1/threads/thread/runs", { input: "Still refused" });
  expect(refused.status).toBe(503);
  await second.server.drain();
  const health = await second.request("/health", undefined, null);
  expect(health.status).toBe(503);
  expect((await health.json()).stopped).toEqual({ at: state.stopped.at, reason: "durable" });
  expect((await second.request("/deployment/stop", {})).status).toBe(200);
  expect(await (await second.request("/deployment/resume", {})).json()).toEqual({ stopped: null, control: { schema: "omega.run-control/v1", scope: "deployment",
    target: "local", action: "resume", actor: { kind: "operator", display: "operator key" }, at: expect.any(String), result: { status: "applied" }, version: 1 } });
  await second.server.close();
  const third = await fixtureState.start();
  expect(await (await third.request("/deployment/stop")).json()).toEqual({ stopped: null });
}, 60_000);

it("allows cancellation while stopped without applying cancelInFlight effects in this slice", async () => {
  const f = await (await fixture()).start();
  const started = await f.client.run({ entry: "wait", input: {} }, { background: true });
  expect((await f.request("/deployment/stop", {})).status).toBe(200);
  expect((await f.request(`/studio/v1/runs/${started.id}/cancel`, {})).status).toBe(200);
  expect((await f.request(`/studio/v1/runs/${started.id}`)).status).toBe(200);
}, 60_000);
