// Who stopped a run, over the real routes of a serve-mode Studio server (the front's x-omega-actor set by hand, as
// deployment-stop-no-display-name.test.ts does): a cancel, a bulk cancel and the deployment's emergency stop store the
// stopper on the run, and the run's record names it. A signed-in user is named by the principal id the front sent, not by
// the display name it verified, and that display name is in no stored file. Queued runs (a one-hour delay) are the
// cancelled runs, so no model is called.
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { withStudioToken, type RunRecordV1, type StudioRunView } from "@omega/studio-protocol";
import { startW5, type W5Server } from "../../e2e/run-protocol-project.js";
import { encodeServeAuthUser } from "../receipts/auth-user.js";
import { studioRunRecordActor } from "../receipts/receipt-actor.js";

const NAME = "Dana Scully-7f3c";
const servers: W5Server[] = [];
afterEach(async () => { await Promise.all(servers.splice(0).map((server) => server.close())); });

async function serve(): Promise<W5Server> {
  const server = await startW5({ identity: { mode: "serve" as const, deployment: null, authHandlers: true } });
  servers.push(server);
  return server;
}

function call(w5: W5Server, route: string, actor: string, init: { method?: string; body?: unknown; authUser?: string } = {}) {
  const headers = new Headers({ "x-omega-actor": actor, "content-type": "application/json" });
  if (init.authUser !== undefined) headers.set("x-omega-auth-user", init.authUser);
  return fetch(w5.server.url + route, withStudioToken(w5.server.token, {
    method: init.method ?? "POST", headers, ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) })
  }));
}

// Under omega serve a run start carries the front's preset decision; this one says the run uses no preset.
const PRESET_DECISION = { "x-omega-preset-decision": JSON.stringify([{ id: null, readable: true }]) };

async function queued(w5: W5Server, input: string): Promise<StudioRunView> {
  const response = await fetch(`${w5.server.url}/studio/v1/runs`, withStudioToken(w5.server.token, {
    method: "POST", headers: { ...PRESET_DECISION, "content-type": "application/json", prefer: "respond-async" },
    body: JSON.stringify({ entry: "talk", input, afterSeconds: 3600 })
  }));
  const run = await response.json() as StudioRunView;
  expect(run.status).toBe("queued");
  return run;
}

async function recordOf(w5: W5Server, runId: string): Promise<RunRecordV1> {
  const response = await fetch(`${w5.server.url}/studio/v1/runs/${runId}`, withStudioToken(w5.server.token));
  expect(response.status).toBe(200);
  const view = await response.json() as StudioRunView & { runRecord?: RunRecordV1 };
  expect(view.status).toBe("cancelled");
  expect(view.runRecord).toBeDefined();
  return view.runRecord!;
}

async function everyFile(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await everyFile(full)); else if (entry.isFile()) out.push(full);
  }
  return out;
}

describe("the record of a run stopped over the serve routes names who stopped it", { timeout: 40_000 }, () => {
  it("a cancel as the deployment token gives the operator \"deployment token\" and stopped_by_operator", async () => {
    const w5 = await serve();
    const run = await queued(w5, "token cancel");
    const response = await call(w5, `/studio/v1/runs/${run.id}/cancel`, "token");
    expect(response.status).toBe(200);
    const answered = await response.json() as StudioRunView & { runRecord?: RunRecordV1 };
    expect(answered.runRecord?.control).toMatchObject({ action: "cancel", actor: { kind: "operator", display: "deployment token" } });
    const record = await recordOf(w5, run.id);
    expect(record.control).toMatchObject({ action: "cancel", actor: { kind: "operator", display: "deployment token" } });
    expect(record.statusReason).toBe("stopped_by_operator");
  });

  it("a cancel as user:dana with a verified display name gives the display \"dana\"; the display name is in no answer or stored file", async () => {
    const w5 = await serve();
    const run = await queued(w5, "user cancel");
    const encoded = encodeServeAuthUser({ identity: "dana", permissions: [], display: { name: NAME } });
    if (!("value" in encoded)) throw new Error("test user refused");
    const response = await call(w5, `/studio/v1/runs/${run.id}/cancel`, "user:dana", { authUser: encoded.value });
    expect(response.status).toBe(200);
    expect(await response.text()).not.toContain(NAME);
    const record = await recordOf(w5, run.id);
    expect(record.control).toMatchObject({ action: "cancel", actor: { kind: "user", display: "dana" } });
    expect(record.statusReason).toBe("cancelled_by_user");
    const listed = await (await fetch(`${w5.server.url}/studio/v1/runs`, withStudioToken(w5.server.token))).text();
    expect(listed).not.toContain(NAME);
    const dir = path.dirname(w5.devStore.location);
    for (const file of await everyFile(dir)) expect((await readFile(file)).includes(Buffer.from(NAME)), file).toBe(false);
  });

  it("a cancel as user:dana@example.com shows the kind's own word, \"user\", in place of the email", async () => {
    const w5 = await serve();
    const run = await queued(w5, "email cancel");
    expect((await call(w5, `/studio/v1/runs/${run.id}/cancel`, "user:dana@example.com")).status).toBe(200);
    const record = await recordOf(w5, run.id);
    expect(record.control).toMatchObject({ action: "cancel", actor: { kind: "user", display: "user" } });
    expect(JSON.stringify(record)).not.toContain("example.com");
    const stored = w5.devStore.policies.stoppedBy(run.id);
    expect(stored).toMatchObject({ action: "cancel", actor: { kind: "user", display: "user" } });
    expect(JSON.stringify(stored)).not.toContain("example.com");
  });

  it("an emergency stop with cancelInFlight gives a stop by the operator for deployment_emergency_stop, without its free-text reason", async () => {
    const w5 = await serve();
    const run = await queued(w5, "emergency");
    const stopped = await call(w5, "/studio/v1/deployment/stop", "token", { body: { reason: "incident 42", cancelInFlight: true } });
    expect(stopped.status).toBe(200);
    const record = await recordOf(w5, run.id);
    expect(record.control).toMatchObject({ action: "stop", actor: { kind: "operator", display: "deployment token" }, reason: "deployment_emergency_stop" });
    expect(record.statusReason).toBe("deployment_emergency_stop");
    expect(JSON.stringify(record)).not.toContain("incident 42");
  });

  it("a bulk cancel as the deployment token gives the operator \"deployment token\" and stopped_by_operator", async () => {
    const w5 = await serve();
    const run = await queued(w5, "bulk cancel");
    const response = await call(w5, "/studio/v1/runs/cancel", "token", { body: { runIds: [run.id] } });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ cancelled: [run.id], skipped: [] });
    const record = await recordOf(w5, run.id);
    expect(record.control).toMatchObject({ action: "cancel", actor: { kind: "operator", display: "deployment token" } });
    expect(record.statusReason).toBe("stopped_by_operator");
  });

  it("a second cancel by another actor keeps the first stopper", async () => {
    const w5 = await serve();
    const run = await queued(w5, "two cancels");
    expect((await call(w5, `/studio/v1/runs/${run.id}/cancel`, "token")).status).toBe(200);
    await call(w5, `/studio/v1/runs/${run.id}/cancel`, "user:dana");
    await call(w5, "/studio/v1/runs/cancel", "service", { body: { runIds: [run.id] } });
    const record = await recordOf(w5, run.id);
    expect(record.control).toMatchObject({ action: "cancel", actor: { kind: "operator", display: "deployment token" } });
    expect(record.statusReason).toBe("stopped_by_operator");
  });
});

describe("studioRunRecordActor maps each receipt actor to a record actor", () => {
  it("names operators by their role or subject and users by their principal id, with the kind's word for an unsafe display", () => {
    expect(studioRunRecordActor("token")).toEqual({ kind: "operator", display: "deployment token" });
    expect(studioRunRecordActor("service")).toEqual({ kind: "operator", display: "platform service" });
    expect(studioRunRecordActor("user:dana")).toEqual({ kind: "user", display: "dana" });
    expect(studioRunRecordActor("user:dana@example.com")).toEqual({ kind: "user", display: "user" });
    expect(studioRunRecordActor("dispatch:ops-bot")).toEqual({ kind: "operator", display: "ops-bot" });
    expect(studioRunRecordActor("dispatch:bearer-x")).toEqual({ kind: "operator", display: "operator" });
    expect(studioRunRecordActor("local")).toEqual({ kind: "user", display: "user" });
    expect(studioRunRecordActor("user")).toEqual({ kind: "user", display: "user" });
  });
});
