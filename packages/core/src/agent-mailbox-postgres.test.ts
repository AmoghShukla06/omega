import { describe, expect, it } from "vitest";
import { createAgentMessage } from "./agent-communication.js";
import { PostgresAgentMailboxStore } from "./agent-mailbox-postgres.js";
import type { AgentMailboxStore } from "./agent-mailbox.js";
import {
  WorkQueueError,
  type WorkQueueEvent,
  type WorkQueueEventStore,
} from "./harness-os/process-queue/index.js";

class MemoryEventStore implements WorkQueueEventStore {
  readonly events: WorkQueueEvent[] = [];

  load(): readonly WorkQueueEvent[] {
    return [...this.events];
  }

  loadAfter(seq: number): readonly WorkQueueEvent[] {
    return this.events.filter((event) => event.seq > seq);
  }

  append(event: WorkQueueEvent): void {
    if (this.events.some((current) => current.seq === event.seq)) {
      throw new WorkQueueError("append_conflict", "sequence already exists");
    }
    this.events.push(event);
  }

  appendIfCurrent(
    event: WorkQueueEvent,
    expectedLastSeq: number,
  ):
    | { readonly appended: true }
    | { readonly appended: false; readonly newer: readonly WorkQueueEvent[] } {
    const last = this.events.at(-1)?.seq ?? -1;
    if (last !== expectedLastSeq)
      return { appended: false, newer: this.loadAfter(expectedLastSeq) };
    this.append(event);
    return { appended: true };
  }
}

const sessionInput = {
  id: "session-1",
  objective: "route work",
  participants: [
    { endpoint: { id: "sender", kind: "agent" as const }, role: "main" as const },
    { endpoint: { id: "worker", kind: "subagent" as const }, role: "worker" as const },
  ],
};

function message(from = "sender", to = "worker") {
  return createAgentMessage({
    from: { id: from, kind: "agent" },
    to: { id: to, kind: "subagent" },
    intent: "request",
    content: "check this",
  });
}

describe("PostgresAgentMailboxStore", () => {
  it("persists sessions and deliveries through the queue conditional append", async () => {
    const events = new MemoryEventStore();
    const first = new PostgresAgentMailboxStore({ eventStore: events, streamId: "mailbox-test" });
    const session = await first.saveSession(sessionInput);
    const delivery = await first.appendDelivery({ sessionId: session.id, message: message() });
    const second = new PostgresAgentMailboxStore({ eventStore: events, streamId: "mailbox-test" });

    await expect(second.getSession(session.id)).resolves.toMatchObject({ id: session.id });
    await expect(second.getDelivery(delivery.id)).resolves.toMatchObject({
      id: delivery.id,
      sequence: 1,
    });
    await expect(
      second.claimNextDelivery(
        { sessionId: session.id, toId: "worker" },
        { id: "worker", kind: "subagent" },
      ),
    ).resolves.toMatchObject({ id: delivery.id, status: "claimed" });
    expect(events.events.every((event) => event.type === "enqueued")).toBe(true);
  });

  it("refreshes before a write so two replicas do not claim the same delivery", async () => {
    const events = new MemoryEventStore();
    const first = new PostgresAgentMailboxStore({ eventStore: events });
    await first.saveSession(sessionInput);
    const delivery = await first.appendDelivery({ sessionId: "session-1", message: message() });
    const second = new PostgresAgentMailboxStore({ eventStore: events });
    const claimed = await first.claimNextDelivery(
      { sessionId: "session-1", toId: "worker" },
      { id: "worker", kind: "subagent" },
    );
    const duplicate = await second.claimNextDelivery(
      { sessionId: "session-1", toId: "worker" },
      { id: "worker", kind: "subagent" },
    );

    expect(claimed?.id).toBe(delivery.id);
    expect(duplicate).toBeUndefined();
  });

  it("retries a claim made on a stale view, so the slower replica gets nothing", async () => {
    const events = new MemoryEventStore();
    const first = new PostgresAgentMailboxStore({ eventStore: events });
    await first.saveSession(sessionInput);
    const delivery = await first.appendDelivery({ sessionId: "session-1", message: message() });
    let lagging = 0;
    const lagged: WorkQueueEventStore = {
      load: () => events.load(),
      loadAfter: (seq) => (lagging-- > 0 ? [] : events.loadAfter(seq)),
      append: (event) => events.append(event),
      appendIfCurrent: (event, expected) => events.appendIfCurrent(event, expected),
    };
    const second = new PostgresAgentMailboxStore({ eventStore: lagged });
    const worker = { id: "worker", kind: "subagent" as const };

    await expect(
      first.claimNextDelivery({ sessionId: "session-1", toId: "worker" }, worker),
    ).resolves.toMatchObject({ id: delivery.id, status: "claimed" });
    // The second replica has not seen the claim: it builds its own on the old tail, the
    // conditional append refuses it, and the retry sees the delivery already claimed.
    lagging = 1;
    await expect(
      second.claimNextDelivery({ sessionId: "session-1", toId: "worker" }, worker),
    ).resolves.toBeUndefined();
    const claims = events.events.filter((event) =>
      JSON.stringify(event.type === "checkpoint" ? null : event.item.payload).includes(
        '"status":"claimed"',
      ),
    );
    expect(claims).toHaveLength(1);
  });

  it("keeps the AgentMailboxStore contract", () => {
    const store: AgentMailboxStore = new PostgresAgentMailboxStore({
      eventStore: new MemoryEventStore(),
    });
    expect(store).toHaveProperty("saveSession");
    store.close?.();
  });
});
