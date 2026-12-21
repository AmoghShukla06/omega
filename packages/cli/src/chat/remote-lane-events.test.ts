import type { AgentMailboxDelivery } from "@omega/core";
import { describe, expect, it, vi } from "vitest";
import {
  createRemoteLaneEvent,
  createRemoteLaneEventRelay,
  createRemoteLaneEventRelayFromEnv,
  isQuotaStallError,
  remoteLaneEventForSettlement,
  remoteLaneEventToNotifyEvent,
  REMOTE_LANE_EVENT_PROTOCOL,
  type RemoteLaneEventRelayTransport,
} from "./remote-lane-events.js";
import { decideTurnNotification } from "./tui/notify-policy.js";

const serverUrl = "https://omega.example.test";
const auth = { enabled: true, headers: { authorization: "Bearer test-token" } };

function transportHarness() {
  const append = vi.fn(
    async (..._args: Parameters<RemoteLaneEventRelayTransport["append"]>) =>
      ({}) as AgentMailboxDelivery,
  );
  const claim = vi.fn(
    async (..._args: Parameters<RemoteLaneEventRelayTransport["claim"]>) =>
      undefined as AgentMailboxDelivery | undefined,
  );
  const acknowledge = vi.fn(
    async (..._args: Parameters<RemoteLaneEventRelayTransport["acknowledge"]>) =>
      ({}) as AgentMailboxDelivery,
  );
  const transport: RemoteLaneEventRelayTransport = {
    append: append as RemoteLaneEventRelayTransport["append"],
    claim: claim as RemoteLaneEventRelayTransport["claim"],
    acknowledge: acknowledge as RemoteLaneEventRelayTransport["acknowledge"],
  };
  return { append, claim, acknowledge, transport };
}

function event(status: "done" | "failed" | "quota-stalled" = "done") {
  return createRemoteLaneEvent({
    eventId: "worker-1:bg-4:done:1",
    parentId: "chat-parent",
    workerId: "worker-1",
    laneId: "bg-4",
    status,
    task: "run the long job",
    at: "2026-12-21T00:00:00.000Z",
  });
}

describe("remote lane event relay", () => {
  it("publishes a stable mailbox delivery and retries a transient append failure", async () => {
    const h = transportHarness();
    h.append.mockRejectedValueOnce(new Error("offline"));
    const relay = createRemoteLaneEventRelay(
      {
        serverUrl,
        auth,
        mailboxSessionId: "mailbox-1",
        parentId: "chat-parent",
        workerId: "worker-1",
        role: "worker",
        sleep: async () => undefined,
        retryDelayMs: 1,
      },
      h.transport,
    );

    expect(await relay.publish(event())).toBe(true);
    expect(h.append).toHaveBeenCalledTimes(2);
    const input = h.append.mock.calls[1]?.[3] as unknown as Record<string, unknown>;
    expect(input.id).toBe("remote-lane:worker-1:bg-4:done:1");
    expect(input.sessionId).toBe("mailbox-1");
    expect((input.message as Record<string, unknown>).intent).toBe("event");
    expect((input.message as Record<string, unknown>).content).toEqual(event());
  });

  it("publishes a lane with a long task as a bounded one-line preview", async () => {
    const h = transportHarness();
    const relay = createRemoteLaneEventRelay(
      {
        serverUrl,
        auth,
        mailboxSessionId: "mailbox-1",
        parentId: "chat-parent",
        workerId: "worker-1",
        role: "worker",
      },
      h.transport,
    );
    const long = createRemoteLaneEvent({
      eventId: "worker-1:bg-5:done:1",
      parentId: "chat-parent",
      workerId: "worker-1",
      laneId: "bg-5",
      status: "done",
      task: `first line\n${"x".repeat(5_000)}`,
      at: "2026-12-21T00:00:00.000Z",
    });
    expect(await relay.publish(long)).toBe(true);
    expect(h.append).toHaveBeenCalledTimes(1);
    const content = (
      h.append.mock.calls[0]?.[3] as unknown as { message: { content: { task: string } } }
    ).message.content;
    expect(content.task.length).toBeLessThanOrEqual(500);
    expect(content.task).toMatch(/^first line x+$/);
  });

  it("does not publish from the parent role", async () => {
    const h = transportHarness();
    const relay = createRemoteLaneEventRelay(
      {
        serverUrl,
        auth,
        mailboxSessionId: "mailbox-1",
        parentId: "chat-parent",
        workerId: "worker-1",
        role: "parent",
      },
      h.transport,
    );
    expect(await relay.publish(event())).toBe(false);
    expect(h.append).not.toHaveBeenCalled();
  });

  it("claims, applies and acknowledges an event only for the authenticated parent", async () => {
    const h = transportHarness();
    h.claim.mockResolvedValue({
      id: "delivery-1",
      message: {
        intent: "event",
        from: { id: "worker-1" },
        to: { id: "chat-parent" },
        content: event(),
      },
    } as unknown as AgentMailboxDelivery);
    const relay = createRemoteLaneEventRelay(
      {
        serverUrl,
        auth,
        mailboxSessionId: "mailbox-1",
        parentId: "chat-parent",
        workerId: "parent-process",
        role: "parent",
      },
      h.transport,
    );
    const received: string[] = [];

    await expect(
      relay.consume((receivedEvent) => {
        received.push(receivedEvent.eventId);
      }),
    ).resolves.toEqual(event());
    expect(received).toEqual([event().eventId]);
    expect(h.claim).toHaveBeenCalledWith(
      serverUrl,
      auth,
      "mailbox-1",
      expect.objectContaining({
        claimer: { id: "chat-parent", kind: "agent" },
        toId: "chat-parent",
        intent: "event",
        availableOnly: true,
      }),
    );
    expect(h.acknowledge).toHaveBeenCalledWith(
      serverUrl,
      auth,
      "delivery-1",
      expect.objectContaining({
        acknowledgement: expect.objectContaining({
          status: "handled",
          by: { id: "chat-parent", kind: "agent" },
        }),
      }),
    );
  });

  it("declines a delivery whose envelope targets a different parent", async () => {
    const h = transportHarness();
    h.claim.mockResolvedValue({
      id: "delivery-bad",
      message: {
        intent: "event",
        from: { id: "worker-1" },
        to: { id: "chat-parent" },
        content: { ...event(), parentId: "another-parent" },
      },
    } as unknown as AgentMailboxDelivery);
    const relay = createRemoteLaneEventRelay(
      {
        serverUrl,
        auth,
        mailboxSessionId: "mailbox-1",
        parentId: "chat-parent",
        workerId: "parent-process",
        role: "parent",
      },
      h.transport,
    );

    await expect(relay.consume(() => undefined)).resolves.toBeUndefined();
    expect(h.acknowledge).toHaveBeenCalledWith(
      serverUrl,
      auth,
      "delivery-bad",
      expect.objectContaining({
        acknowledgement: expect.objectContaining({ status: "declined" }),
      }),
    );
  });
});

describe("remote lane event helpers", () => {
  it("marks quota and rate-limit failures as quota-stalled", () => {
    expect(isQuotaStallError(new Error("provider returned 429: rate limit"))).toBe(true);
    expect(
      remoteLaneEventForSettlement(
        { laneId: "bg-1", task: "work", status: "failed", error: "quota exhausted" },
        {
          OMEGA_REMOTE_LANE_PARENT_ID: "parent",
          OMEGA_REMOTE_LANE_WORKER_ID: "worker",
        },
      )?.status,
    ).toBe("quota-stalled");
    expect(
      remoteLaneEventForSettlement(
        { laneId: "bg-1", task: "work", status: "failed", error: "bad input" },
        {
          OMEGA_REMOTE_LANE_PARENT_ID: "parent",
          OMEGA_REMOTE_LANE_WORKER_ID: "worker",
        },
      )?.status,
    ).toBe("failed");
  });

  it("maps remote events into the existing notification policy", () => {
    expect(remoteLaneEventToNotifyEvent(event())).toEqual({
      kind: "lane-settled",
      laneId: "bg-4",
      status: "done",
      task: "run the long job",
    });
    const stalled = remoteLaneEventToNotifyEvent(event("quota-stalled"));
    expect(stalled).toEqual({
      kind: "lane-stalled",
      laneId: "bg-4",
      task: "run the long job",
    });
    expect(decideTurnNotification(stalled)?.message).toBe(
      "Omega — background bg-4 quota-stalled: run the long job",
    );
  });

  it("requires the mailbox, parent and server settings before enabling the relay", () => {
    expect(
      createRemoteLaneEventRelayFromEnv({ OMEGA_REMOTE_LANE_PARENT_ID: "parent" }),
    ).toBeUndefined();
    const relay = createRemoteLaneEventRelayFromEnv({
      OMEGA_REMOTE_LANE_SERVER_URL: "https://omega.example.test/",
      OMEGA_REMOTE_LANE_MAILBOX_SESSION: "mailbox-1",
      OMEGA_REMOTE_LANE_PARENT_ID: "parent",
      OMEGA_REMOTE_LANE_WORKER_ID: "worker",
      OMEGA_REMOTE_LANE_ROLE: "worker",
      OMEGA_REMOTE_LANE_SERVER_TOKEN: "token",
    });
    expect(relay).toBeDefined();
    expect(REMOTE_LANE_EVENT_PROTOCOL).toBe("omega-chat-remote-lane-event/v1");
  });
});
