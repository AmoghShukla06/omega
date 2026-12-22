// The PostgreSQL agent mailbox against a REAL PostgreSQL server: two store instances stand in for two serve
// replicas on one table and stream, and every delivery must be claimed exactly once between them.
//
// Runs only when OMEGA_TEST_POSTGRES_URL names a server (CI's `postgres` job starts one in a service
// container); OMEGA_TEST_PSQL overrides the `psql` binary. Each run uses its own schema and drops it.

import { execFileSync } from "node:child_process";

import { afterAll, describe, expect, it } from "vitest";

import { createAgentMessage } from "./agent-communication.js";
import { PostgresAgentMailboxStore } from "./agent-mailbox-postgres.js";
import type { AgentMailboxDelivery } from "./agent-mailbox.js";
import {
  createWorkQueuePostgresEventStore,
  type WorkQueueEventStore,
} from "./harness-os/process-queue/index.js";

const CONNECTION = process.env.OMEGA_TEST_POSTGRES_URL?.trim() ?? "";
const PSQL = process.env.OMEGA_TEST_PSQL?.trim() || "psql";
const SCHEMA = `omega_mbx_it_${process.pid}_${Date.now().toString(36)}`;
const WORKER = { id: "worker", kind: "subagent" as const };

function psql(sql: string): string {
  return execFileSync(
    PSQL,
    [
      "--no-psqlrc",
      "--set",
      "ON_ERROR_STOP=1",
      "--tuples-only",
      "--no-align",
      "--dbname",
      CONNECTION,
      "--command",
      sql,
    ],
    {
      encoding: "utf8",
    },
  );
}

function events(): WorkQueueEventStore {
  return createWorkQueuePostgresEventStore({
    connectionString: CONNECTION,
    schema: SCHEMA,
    streamId: "agent-mailboxes",
    psqlCommand: PSQL,
  });
}

describe.skipIf(CONNECTION.length === 0)("agent mailbox on a real PostgreSQL server", () => {
  afterAll(() => {
    psql(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
  });

  it("hands each delivery to exactly one of two replicas, even when one claims on a stale view", async () => {
    const first = new PostgresAgentMailboxStore({ eventStore: events() });
    await first.saveSession({
      id: "it-session",
      objective: "route work",
      participants: [
        { endpoint: { id: "sender", kind: "agent" }, role: "main" },
        { endpoint: WORKER, role: "worker" },
      ],
    });
    const sent: string[] = [];
    for (let index = 0; index < 6; index += 1) {
      const delivery = await first.appendDelivery({
        sessionId: "it-session",
        message: createAgentMessage({
          from: { id: "sender", kind: "agent" },
          to: WORKER,
          intent: "request",
          content: `item ${index}`,
        }),
      });
      sent.push(delivery.id);
    }

    // The second replica reads the log once, then misses the next tail read: its claim is built on a stale view.
    const shared = events();
    let lagging = 0;
    const second = new PostgresAgentMailboxStore({
      eventStore: {
        load: () => shared.load(),
        loadAfter: (seq) => (lagging-- > 0 ? [] : shared.loadAfter!(seq)),
        append: (event) => shared.append(event),
        appendIfCurrent: (event, expected) => shared.appendIfCurrent!(event, expected),
        close: () => shared.close?.(),
      },
    });
    const claimed: AgentMailboxDelivery[] = [];
    for (let round = 0; claimed.length < sent.length && round < 20; round += 1) {
      const fromFirst = await first.claimNextDelivery(
        { sessionId: "it-session", toId: "worker" },
        WORKER,
      );
      if (fromFirst !== undefined) claimed.push(fromFirst);
      lagging = 1;
      const fromSecond = await second.claimNextDelivery(
        { sessionId: "it-session", toId: "worker" },
        WORKER,
      );
      if (fromSecond !== undefined) claimed.push(fromSecond);
    }

    expect(claimed.map((delivery) => delivery.id).sort()).toEqual([...sent].sort());
    expect(new Set(claimed.map((delivery) => delivery.id)).size).toBe(sent.length);
    await expect(
      first.claimNextDelivery({ sessionId: "it-session", toId: "worker" }, WORKER),
    ).resolves.toBeUndefined();
    await expect(
      second.claimNextDelivery({ sessionId: "it-session", toId: "worker" }, WORKER),
    ).resolves.toBeUndefined();

    // A restarted replica replays the same mailbox from the table.
    const restarted = new PostgresAgentMailboxStore({ eventStore: events() });
    const snapshot = await restarted.snapshot("it-session");
    expect(snapshot.deliveries.map((delivery) => delivery.status)).toEqual(
      Array.from({ length: sent.length }, () => "claimed"),
    );
    for (const store of [first, second, restarted]) store.close();
  });
});
