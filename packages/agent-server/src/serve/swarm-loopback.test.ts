import { request } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { startLoopbackSwarmHub, type LoopbackSwarmHub } from "./swarm-loopback.js";

const hubs: LoopbackSwarmHub[] = [];
afterEach(async () => {
  for (const hub of hubs.splice(0)) await hub.close();
});

async function start(operatorToken?: string): Promise<LoopbackSwarmHub> {
  const hub = await startLoopbackSwarmHub({
    ownerId: "loopback-test",
    ...(operatorToken === undefined ? {} : { operatorToken }),
  });
  hubs.push(hub);
  return hub;
}

const createSwarm = (hub: LoopbackSwarmHub, headers: Record<string, string> = {}) =>
  fetch(`${hub.url}/swarm/v1/swarms`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ swarmId: "alpha", token: "chosen-by-caller" }),
  });

describe("startLoopbackSwarmHub", () => {
  it("serves the swarm routes on 127.0.0.1 and nothing else", async () => {
    const hub = await start();
    expect(hub.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u);
    hub.hub.createSwarm("alpha", "swarm-token");
    const lease = await fetch(`${hub.url}/swarm/v1/lease`, {
      method: "POST",
      headers: { authorization: "Bearer swarm-token", "content-type": "application/json" },
      body: JSON.stringify({ swarmId: "alpha", workerId: "worker-a", waitMs: 0 }),
    });
    expect(lease.status).toBe(200);
    expect(await lease.json()).toEqual({ lease: null });
    expect((await fetch(`${hub.url}/runs/claim-next`, { method: "POST" })).status).toBe(404);
  });

  it("never lets an unauthenticated local caller create or replace a swarm", async () => {
    const hub = await start();
    hub.hub.createSwarm("alpha", "swarm-token");
    expect((await createSwarm(hub)).status).toBe(401);
    expect(hub.hub.authorize("alpha", "swarm-token")).toBe(true);
    expect(hub.hub.authorize("alpha", "chosen-by-caller")).toBe(false);
  });

  it("creates a swarm over HTTP for a caller holding the operator token", async () => {
    const hub = await start("operator-token");
    const response = await createSwarm(hub, { authorization: "Bearer operator-token" });
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ swarmId: "alpha", token: "chosen-by-caller" });
  });
});

describe("the swarm routes over HTTP", () => {
  const post = (hub: LoopbackSwarmHub, route: string, body: unknown, headers = {}) =>
    fetch(`${hub.url}/swarm/v1/${route}`, {
      method: "POST",
      headers: { authorization: "Bearer swarm-token", ...headers },
      body: JSON.stringify({ swarmId: "alpha", workerId: "worker-a", ...(body as object) }),
    });
  const withSwarm = async (publicOrigin?: string): Promise<LoopbackSwarmHub> => {
    const hub = await startLoopbackSwarmHub({ publicOrigin: () => publicOrigin });
    hubs.push(hub);
    hub.hub.createSwarm("alpha", "swarm-token");
    return hub;
  };
  const enqueue = (hub: LoopbackSwarmHub) =>
    hub.hub.enqueue({ swarmId: "alpha", nodeId: "n", subtaskId: "m", kind: "k", payload: {} });

  it("trusts a proxy's https only when the operator set an https public origin, and never the Host", async () => {
    const lease = async (origin: string | undefined, headers: Record<string, string>) =>
      (await post(await withSwarm(origin), "lease", { waitMs: 0 }, headers)).status;
    const https = { "x-forwarded-proto": "https", "x-forwarded-for": "203.0.113.7" };
    expect(await lease("https://hub.example", https)).toBe(200);
    expect(await lease(undefined, https)).toBe(400);
    expect(await lease("http://hub.example", https)).toBe(400);
    expect(await lease("https://hub.example", { "x-forwarded-proto": "http" })).toBe(400);
    expect(await lease("https://hub.example", { "x-forwarded-proto": "https, http" })).toBe(400);
    // A loopback Host proves nothing once a proxy passed the request on.
    expect(await lease("https://hub.example", { "x-forwarded-for": "203.0.113.7" })).toBe(400);
  });

  it("refuses a missing or unknown bearer before it reads the body", async () => {
    const hub = await withSwarm();
    for (const authorization of [undefined, "Bearer not-a-token"]) {
      const status = await new Promise<number | undefined>((resolve, reject) => {
        // The body is announced and never sent: a hub that read it first would never answer.
        const req = request(`${hub.url}/swarm/v1/artifacts`, {
          method: "POST",
          headers: {
            "content-length": "8000000",
            ...(authorization === undefined ? {} : { authorization }),
          },
        });
        req.on("response", (response) => {
          resolve(response.statusCode);
          req.destroy();
        });
        req.on("error", reject);
        req.flushHeaders();
      });
      expect(status).toBe(401);
    }
  });

  it("refuses a waitMs or a fence that is not a number", async () => {
    const hub = await withSwarm();
    for (const waitMs of ["soon", null, {}])
      expect((await post(hub, "lease", { waitMs })).status).toBe(400);
    enqueue(hub);
    const { lease } = (await (await post(hub, "lease", { waitMs: 0 })).json()) as {
      lease: { leaseId: string };
    };
    for (const route of ["renew", "complete", "progress"])
      for (const fence of [undefined, "1", null])
        expect(
          (await post(hub, route, { leaseId: lease.leaseId, fence, status: "running" })).status,
        ).toBe(400);
    expect((await post(hub, "heartbeat", { leases: [{ leaseId: lease.leaseId }] })).status).toBe(
      400,
    );
  });

  it("stops waiting for a worker that hung up, so new work goes to one that is there", async () => {
    const hub = await withSwarm();
    const hangUp = new AbortController();
    const waiting = fetch(`${hub.url}/swarm/v1/lease`, {
      method: "POST",
      signal: hangUp.signal,
      headers: { authorization: "Bearer swarm-token" },
      body: JSON.stringify({ swarmId: "alpha", workerId: "gone", waitMs: 20_000 }),
    });
    setTimeout(() => hangUp.abort(), 100);
    await expect(waiting).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 100));
    enqueue(hub);
    expect(await (await post(hub, "lease", { waitMs: 2_000 })).json()).toMatchObject({
      lease: { item: { subtaskId: "m" } },
    });
    expect(hub.hub.busyWorkers("alpha")).toEqual(["worker-a"]);
  });
});
