// The CLI mailbox client against a real `omega serve` (startAgentServer): the /agent-mailboxes routes it calls are
// served by the swarm mount, through the front server's token admission, with the exact bodies the CLI sends.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as server from "@omega/agent-server";
import { afterEach, describe, expect, it } from "vitest";
import {
  acknowledgeCodeWorkerMailboxDelivery,
  claimCodeWorkerMailboxDelivery,
  codeWorkerMailboxSnapshot,
  type CodeWorkerMailboxTransport,
} from "./code-worker-mailbox-transport.js";
import {
  appendRemoteAgentMailboxDelivery,
  ensureRemoteAgentMailboxSession,
  getRemoteAgentMailboxSession,
  tryGetRemoteAgentMailboxSnapshot,
} from "./omega-server-client.js";

const TOKEN = "synthetic-mailbox-serve-token-0000000000000000";
const FIXTURE = fileURLToPath(
  new URL("../../agent-server/fixtures/serve-fixture", import.meta.url),
);
const MAIN = { id: "agent:main", kind: "agent" as const, agentId: "main" };
const WORKER = { id: "omega-code-worker", kind: "agent" as const, agentId: "omega-code-worker" };
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

async function serve(): Promise<CodeWorkerMailboxTransport & { readonly kind: "server" }> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-mailbox-serve-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const handle = await server.startAgentServer({
    projectPath: FIXTURE,
    token: TOKEN,
    port: 0,
    storePath: path.join(dir, "runs.sqlite"),
    env: {},
  });
  cleanups.push(() => handle.close());
  return {
    kind: "server",
    serverUrl: handle.url,
    auth: { enabled: true, headers: { authorization: `Bearer ${TOKEN}` } },
  };
}

describe("the CLI mailbox client against omega serve", { timeout: 60_000 }, () => {
  it("opens, sends, claims, acknowledges and reads a mailbox session through the served routes", async () => {
    const transport = await serve();
    const { serverUrl, auth } = transport;
    await expect(
      tryGetRemoteAgentMailboxSnapshot(serverUrl, auth, "hosted-session"),
    ).resolves.toBeUndefined();
    const session = await ensureRemoteAgentMailboxSession(serverUrl, auth, "hosted-session", {
      id: "hosted-session",
      objective: "Assign hosted work to the native code worker.",
      participants: [
        { endpoint: MAIN, role: "main", required: true },
        { endpoint: WORKER, role: "worker", required: true },
      ],
    });
    expect(session.id).toBe("hosted-session");
    await expect(
      ensureRemoteAgentMailboxSession(serverUrl, auth, "hosted-session", {}),
    ).resolves.toMatchObject({ id: "hosted-session" });

    const sent = await appendRemoteAgentMailboxDelivery(serverUrl, auth, "hosted-session", {
      id: "hosted-delivery",
      threadId: "hosted-thread",
      message: {
        from: MAIN,
        to: WORKER,
        intent: "delegation",
        content: "write hosted mailbox-run evidence",
        timestamp: "2026-06-03T00:00:00.000Z",
      },
    });
    expect(sent).toMatchObject({
      id: "hosted-delivery",
      status: "queued",
      message: { from: { id: "agent:main" }, to: { id: "omega-code-worker" } },
    });
    expect(sent.message.metadata).toMatchObject({
      communicationBoundary: "untrusted-inter-agent-artifact",
      sender: { id: "agent:main", principal: "operator" },
    });

    const claimed = await claimCodeWorkerMailboxDelivery(
      transport,
      "hosted-session",
      { toId: WORKER.id, threadId: "hosted-thread" },
      WORKER,
      {
        leaseMs: 60_000,
        metadata: { source: "omega-cli", transport: "server" },
      },
    );
    expect(claimed).toMatchObject({
      id: "hosted-delivery",
      status: "claimed",
      claimedBy: { id: "omega-code-worker" },
    });
    await expect(
      claimCodeWorkerMailboxDelivery(transport, "hosted-session", { toId: WORKER.id }, WORKER, {}),
    ).resolves.toBeUndefined();

    const acknowledged = await acknowledgeCodeWorkerMailboxDelivery(transport, "hosted-delivery", {
      status: "handled",
      by: WORKER,
      summary: "done",
    });
    expect(acknowledged).toMatchObject({
      status: "acknowledged",
      acknowledgement: { status: "handled", by: { id: "omega-code-worker" } },
    });

    const snapshot = await codeWorkerMailboxSnapshot(transport, "hosted-session");
    expect(snapshot.deliveries.map((delivery) => [delivery.id, delivery.status])).toEqual([
      ["hosted-delivery", "acknowledged"],
    ]);
    await expect(
      getRemoteAgentMailboxSession(serverUrl, auth, "hosted-session"),
    ).resolves.toMatchObject({ id: "hosted-session" });
  });

  it("refuses a caller without the serve credential", async () => {
    const { serverUrl } = await serve();
    const refused = await fetch(`${serverUrl}/agent-mailboxes/hosted-session`);
    expect(refused.status).toBe(401);
    const wrong = await fetch(`${serverUrl}/agent-mailboxes/hosted-session`, {
      headers: { authorization: "Bearer wrong-token" },
    });
    expect(wrong.status).toBe(401);
  });
});
