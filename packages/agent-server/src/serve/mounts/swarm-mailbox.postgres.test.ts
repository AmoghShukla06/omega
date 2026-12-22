// Two swarm mounts on one PostgreSQL mailbox log, as two `omega serve` replicas with the same run store: each message
// is claimed exactly once between them. Runs only when OMEGA_TEST_POSTGRES_URL names a server (OMEGA_TEST_PSQL
// overrides the `psql` binary); each run uses its own schema and drops it.
import { execFileSync } from "node:child_process";
import { Readable } from "node:stream";
import { afterAll, describe, expect, it } from "vitest";
import type { ServeMountContext } from "./types.js";
import { createSwarmMount } from "./swarm.js";

const CONNECTION = process.env.OMEGA_TEST_POSTGRES_URL?.trim() ?? "";
const PSQL = process.env.OMEGA_TEST_PSQL?.trim() || "psql";
const SCHEMA = `omega_mbx_route_${process.pid}_${Date.now().toString(36)}`;

async function call(
  mount: ReturnType<typeof createSwarmMount>["mount"],
  pathname: string,
  principal: ServeMountContext["principal"],
  body: object = {},
): Promise<{ status: number; value?: any }> {
  const req = Readable.from([JSON.stringify(body)]) as unknown as ServeMountContext["req"];
  Object.assign(req, { headers: {} });
  let answer: { status: number; value?: any } = { status: 0 };
  await mount.handle({
    method: "POST",
    pathname,
    req,
    res: { headersSent: false },
    cors: {},
    principal,
    sendJson: (status: number, value: unknown) => {
      answer = { status, value };
    },
    sendError: (status: number, code: string) => {
      answer = { status, value: { error: code } };
    },
  } as unknown as ServeMountContext);
  return answer;
}

describe.skipIf(CONNECTION.length === 0)("swarm mailbox routes on a real PostgreSQL log", () => {
  afterAll(() => {
    execFileSync(PSQL, [
      "--no-psqlrc",
      "--set",
      "ON_ERROR_STOP=1",
      "--dbname",
      CONNECTION,
      "--command",
      `DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`,
    ]);
  });

  it("claims each message once across two replicas", async () => {
    const postgres = { connectionString: CONNECTION, schema: SCHEMA, psqlCommand: PSQL };
    const replicas = ["replica-a", "replica-b"].map((ownerId) =>
      createSwarmMount({ ownerId, mailbox: { postgres } }),
    );
    try {
      const [a, b] = replicas as [(typeof replicas)[number], (typeof replicas)[number]];
      expect(
        await call(
          a.mount,
          "/agent-mailboxes",
          { kind: "token" },
          {
            id: "pg-session",
            objective: "route work",
            participants: [
              { endpoint: { id: "sender", kind: "agent" }, role: "main" },
              { endpoint: { id: "worker", kind: "subagent" }, role: "worker" },
            ],
          },
        ),
      ).toMatchObject({ status: 201 });
      for (const content of ["one", "two", "three", "four"])
        expect(
          await call(
            b.mount,
            "/agent-mailboxes/pg-session/deliveries",
            { kind: "user", id: "sender" },
            { to: "worker", content },
          ),
        ).toMatchObject({ status: 201 });
      const claimed: string[] = [];
      for (let round = 0; round < 3; round += 1)
        for (const replica of [a, b]) {
          const answer = await call(replica.mount, "/agent-mailboxes/pg-session/claim", {
            kind: "user",
            id: "worker",
          });
          expect(answer.status).toBe(200);
          if (answer.value.claimed === true) claimed.push(answer.value.delivery.id);
        }
      expect(claimed).toHaveLength(4);
      expect(new Set(claimed).size).toBe(4);
    } finally {
      for (const replica of replicas) replica.close();
    }
  });
});
