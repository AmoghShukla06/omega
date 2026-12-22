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
