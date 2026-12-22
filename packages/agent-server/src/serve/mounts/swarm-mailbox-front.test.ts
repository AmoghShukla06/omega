// The mailbox routes behind the real front server, with a project `authenticate` hook: a user principal is admitted on
// the token routes, and every identity it puts in a body is replaced by its own.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { startFrontServer } from "../front-server.js";
import { ServeOriginPolicy } from "../origin-policy.js";
import { serveTokenDigest } from "../token.js";
import { createSwarmMount } from "./swarm.js";

const TOKEN = "synthetic-mailbox-front-token-00000000000000000";
const cleanups: Array<() => Promise<unknown> | void> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

async function front(): Promise<
  (
    user: string,
    method: string,
    path: string,
    body?: unknown,
  ) => Promise<{ status: number; body: any }>
> {
  const upstream = createServer((_req, res) => {
    res.writeHead(404, { "content-type": "application/json" });
    res.end("{}");
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        upstream.close(() => resolve());
        upstream.closeAllConnections();
      }),
  );
  const swarm = createSwarmMount({ ownerId: "mailbox-front" });
  cleanups.push(() => swarm.close());
  const server = await startFrontServer({
    host: "127.0.0.1",
    port: 0,
    tokenDigest: serveTokenDigest(TOKEN),
    upstream: { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port, token: TOKEN },
    origins: new ServeOriginPolicy([]),
    studioPage: false,
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }),
    draining: () => false,
    authenticate: ({ headers }) =>
      typeof headers["x-fixture-user"] === "string"
        ? { kind: "user", id: headers["x-fixture-user"] }
        : null,
    mounts: [swarm.mount],
    env: {},
  });
  cleanups.push(() => server.close(100));
  return async (user, method, path, body) => {
    const response = await fetch(`http://127.0.0.1:${server.port}${path}`, {
      method,
      headers: { "x-fixture-user": user, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() };
  };
}

describe("agent mailbox routes behind the front server", () => {
  it("admits a project user and stamps its identity over every forged one", async () => {
    const as = await front();
    expect(
      await as("alice", "POST", "/agent-mailboxes", {
        id: "front-session",
        objective: "route work",
        participants: [
          { endpoint: { id: "alice", kind: "human" }, role: "main" },
          { endpoint: { id: "bob", kind: "human" }, role: "worker" },
          { endpoint: { id: "carol", kind: "human" }, role: "reviewer" },
        ],
      }),
    ).toMatchObject({ status: 201 });

    const sent = await as("alice", "POST", "/agent-mailboxes/front-session/deliveries", {
      message: { from: { id: "carol" }, to: { id: "bob" }, content: "review this" },
    });
    expect(sent).toMatchObject({
      status: 201,
      body: {
        delivery: {
          message: {
            from: { id: "alice" },
            metadata: { sender: { id: "alice", principal: "user" } },
          },
        },
      },
    });
    const deliveryId = sent.body.delivery.id as string;

    // Carol is listed but is not the recipient: she can neither claim nor acknowledge Bob's mail.
    expect(
      await as("carol", "POST", "/agent-mailboxes/front-session/claim", {
        to: "bob",
        claimer: { id: "bob" },
      }),
    ).toMatchObject({ status: 200, body: { claimed: false } });
    expect(
      await as("carol", "POST", `/agent-mailbox-deliveries/${deliveryId}/ack`, {
        status: "handled",
        by: { id: "bob" },
      }),
    ).toMatchObject({ status: 403, body: { error: { code: "agent_mailbox_peer_not_allowed" } } });

    expect(
      await as("bob", "POST", "/agent-mailboxes/front-session/claim", {
        to: "alice",
        claimer: { id: "carol" },
      }),
    ).toMatchObject({
      status: 200,
      body: { claimed: true, delivery: { id: deliveryId, claimedBy: { id: "bob" } } },
    });
    expect(
      await as("bob", "POST", `/agent-mailbox-deliveries/${deliveryId}/ack`, {
        status: "handled",
        by: { id: "carol" },
      }),
    ).toMatchObject({
      status: 200,
      body: { delivery: { status: "acknowledged", acknowledgement: { by: { id: "bob" } } } },
    });

    // Someone the session does not list cannot read it.
    expect(await as("mallory", "GET", "/agent-mailboxes/front-session")).toMatchObject({
      status: 404,
    });
  });
});
