import { describe, expect, it } from "vitest";
import { createAgentMessage } from "./agent-communication.js";
import { PostgresAgentMailboxStore } from "./agent-mailbox-postgres.js";
import type { AgentMailboxStore } from "./agent-mailbox.js";
import {
  WorkQueueError,
  type WorkQueueLogEvent,
  type WorkQueueEventStore,
} from "./harness-os/process-queue/index.js";

class MemoryEventStore implements WorkQueueEventStore {
  readonly events: WorkQueueLogEvent[] = [];

  load(): readonly WorkQueueLogEvent[] {
    return [...this.events];
  }

  loadAfter(seq: number): readonly WorkQueueLogEvent[] {
    return this.events.filter((event) => event.seq > seq);
  }

  append(event: WorkQueueLogEvent): void {
    if (this.events.some((current) => current.seq === event.seq)) {
      throw new WorkQueueError("append_conflict", "sequence already exists");
    }
    this.events.push(event);
  }

  appendIfCurrent(
    event: WorkQueueLogEvent,
    expectedLastSeq: number,
  ):
    | { readonly appended: true }
    | { readonly appended: false; readonly newer: readonly WorkQueueLogEvent[] } {
    const last = this.events.at(-1)?.seq ?? -1;
    if (last !== expectedLastSeq)
      return { appended: false, newer: this.loadAfter(expectedLastSeq) };
    this.append(event);
    return { appended: true };
  }

  replace(events: readonly WorkQueueLogEvent[]): void {
    const first = events[0]!.seq;
    if (this.events.some((event) => event.seq >= first))
      throw new WorkQueueError("append_conflict", "sequence already exists");
    this.events.splice(0, this.events.length, ...events);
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

  it("compacts its log and drops old settled mail, but never live mail, sequence numbers or resend answers", async () => {
    const events = new MemoryEventStore();
    const store = new PostgresAgentMailboxStore({ eventStore: events, retainedDeliveries: 10 });
    const replica = new PostgresAgentMailboxStore({ eventStore: events, retainedDeliveries: 10 });
    await store.saveSession(sessionInput);
    const worker = { id: "worker", kind: "subagent" as const };
    const send = (id: string) =>
      store.appendDelivery({ id, sessionId: "session-1", message: message() });
    await send("live");
    let most = 0;
    for (let index = 0; index < 1_500; index += 1) {
      await send(`mail-${index}`);
      await store.acknowledgeDelivery(`mail-${index}`, { status: "handled", by: worker });
      most = Math.max(most, events.events.length);
    }
    expect(most).toBeLessThanOrEqual(1_001);
    const reopened = new PostgresAgentMailboxStore({ eventStore: events, retainedDeliveries: 10 });
    for (const view of [store, replica, reopened]) {
      expect((await view.listDeliveries()).length).toBeLessThan(600);
      expect(await view.getDelivery("live")).toMatchObject({ status: "queued", sequence: 1 });
      expect(await view.getDelivery("mail-0")).toBeUndefined();
      expect(await view.hasSettledDelivery("mail-0")).toBe(true);
      expect(await view.hasSettledDelivery("mail-1499")).toBe(false);
    }
    // A resend of dropped mail gets its old answer and queues nothing; other content under that id is refused.
    const before = events.events.length;
    expect(await send("mail-0")).toMatchObject({ status: "acknowledged", sequence: 2 });
    await expect(
      store.appendDelivery({
        id: "mail-0",
        sessionId: "session-1",
        message: { ...message(), content: "something else" },
      }),
    ).rejects.toThrow(/identity conflict/u);
    expect(events.events).toHaveLength(before);
    expect((await send("next")).sequence).toBe(1_502);
  });

  it("keeps the copy of a re-delivered message while the original is there, so neither is handed out again", async () => {
    const events = new MemoryEventStore();
    const store = new PostgresAgentMailboxStore({ eventStore: events, retainedDeliveries: 0 });
    await store.saveSession(sessionInput);
    const worker = { id: "worker", kind: "subagent" as const };
    await store.appendDelivery({
      id: "original",
      sessionId: "session-1",
      message: message(),
      createdAt: "2030-01-01T00:00:00.000Z",
    });
    await store.appendDelivery({
      id: "copy",
      sessionId: "session-1",
      message: message(),
      parentDeliveryId: "original",
      metadata: { recoveryRedeliveredFrom: "original" },
    });
    await store.acknowledgeDelivery("copy", { status: "handled", by: worker });
    for (let index = 0; index < 600; index += 1) {
      await store.appendDelivery({
        id: `mail-${index}`,
        sessionId: "session-1",
        message: message(),
      });
      await store.acknowledgeDelivery(`mail-${index}`, { status: "handled", by: worker });
    }
    expect(await store.hasSettledDelivery("mail-0")).toBe(true);
    expect(
      await store.claimNextDelivery({ sessionId: "session-1", toId: "worker" }, worker),
    ).toBeUndefined();
  });

  it("keeps the AgentMailboxStore contract", () => {
    const store: AgentMailboxStore = new PostgresAgentMailboxStore({
      eventStore: new MemoryEventStore(),
    });
    expect(store).toHaveProperty("saveSession");
    store.close?.();
  });
});
