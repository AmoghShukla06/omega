import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  FileAgentMailboxStore,
  type AgentReference
} from "@omega/core";
import {
  acknowledgeCodeWorkerMailboxDelivery,
  claimCodeWorkerMailboxDelivery,
  codeWorkerMailboxSnapshot,
  codeWorkerMailboxTransportToJson,
  type CodeWorkerMailboxTransport
} from "./code-worker-mailbox-transport.js";

describe("code-worker mailbox transport", () => {
  it("projects file and server transports to JSON", () => {
    expect(codeWorkerMailboxTransportToJson({
      kind: "file",
      mailboxStorePath: ".omega/agent-mailboxes.json"
    })).toEqual({
      mailboxStorePath: ".omega/agent-mailboxes.json"
    });
    expect(codeWorkerMailboxTransportToJson({
      kind: "server",
      serverUrl: "http://omega.server",
      auth: { enabled: true, headers: { Authorization: "Bearer test" } }
    })).toEqual({
      serverUrl: "http://omega.server"
    });
  });

  it("claims, acknowledges, and snapshots file-backed mailbox deliveries", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-code-worker-mailbox-transport-"));
    try {
      const mailboxStorePath = path.join(tmp, "agent-mailboxes.json");
      const mailboxStore = new FileAgentMailboxStore(mailboxStorePath);
      await mailboxStore.saveSession({
        id: "session-1",
        objective: "Run a native code-worker mailbox task.",
        participants: [
          { endpoint: mainRef(), role: "main", required: true },
          { endpoint: workerRef(), role: "worker", required: true }
        ],
        policy: { allowedPeerEdges: [{ fromId: mainRef().id, toId: workerRef().id }] }
      });
      await mailboxStore.appendDelivery({
        id: "delivery-1",
        sessionId: "session-1",
        message: {
          from: mainRef(),
          to: workerRef(),
          intent: "delegation",
          content: "Implement the transport wrapper.",
          timestamp: "2026-06-05T00:00:00.000Z"
        }
      }, { caller: mainRef() });

      const transport: CodeWorkerMailboxTransport = {
        kind: "file",
        mailboxStorePath
      };
      const claimed = await claimCodeWorkerMailboxDelivery(transport, "session-1", {
        sessionId: "session-1",
        toId: "omega-code-worker",
        now: "2026-06-05T00:01:00.000Z"
      }, workerRef(), {
        leaseMs: 1000,
        now: "2026-06-05T00:01:00.000Z",
        metadata: { source: "test" },
        caller: workerRef()
      });

      expect(claimed).toMatchObject({
        id: "delivery-1",
        status: "claimed",
        claimedBy: expect.objectContaining({
          id: "omega-code-worker"
        })
      });

      const acknowledged = await acknowledgeCodeWorkerMailboxDelivery(transport, "delivery-1", {
        by: workerRef(),
        status: "handled",
        at: "2026-06-05T00:02:00.000Z",
        summary: "Handled by transport test.",
        evidenceRefs: ["omega://code-worker-runs/run-1"],
        artifactRefs: ["omega://code-worker-runs/run-1"],
        metadata: { source: "test" }
      }, { caller: workerRef() });

      expect(acknowledged).toMatchObject({
        id: "delivery-1",
        status: "acknowledged",
        acknowledgement: expect.objectContaining({
          status: "handled",
          summary: "Handled by transport test.",
          evidenceRefs: ["omega://code-worker-runs/run-1"],
          artifactRefs: ["omega://code-worker-runs/run-1"],
          metadata: { source: "test" }
        })
      });
      await expect(codeWorkerMailboxSnapshot(transport, "session-1", { caller: workerRef() })).resolves.toMatchObject({
        session: expect.objectContaining({ id: "session-1" }),
        summary: expect.objectContaining({
          acknowledgedCount: 1,
          pendingCount: 0
        })
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

function mainRef(): AgentReference {
  return { id: "agent:main", kind: "agent", agentId: "main" };
}

function workerRef(): AgentReference {
  return { id: "omega-code-worker", kind: "agent", agentId: "omega-code-worker" };
}
