// Ticket and barrier storage primitive on the Postgres run store: two pools on one database schema per case, as two
// replicas share one database, with revision overlap on. It runs only when OMEGA_TEST_POSTGRES_URL names a database;
// without it the suite is reported skipped, never green. The URL is never printed.
import { afterEach, describe, expect, it, vi } from "vitest";
import { runtimeKey } from "../store/revision-ownership.js";
import { NOW_MS, openPostgresPool, PostgresStudioRunStoreError, type PostgresPool } from "./postgres-connection.js";
import { dropPostgresStudioRunStoreSchema } from "./postgres-run-store.js";
import { migratePostgresRunStore } from "./postgres-schema.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Fn = (...args: any[]) => Promise<any>;
const tickets = (await import("./postgres-revision-tickets.js").catch(() => ({}))) as Record<string, unknown>;
const control = (await import("./postgres-revision-control.js").catch(() => ({}))) as Record<string, unknown>;
function from(module: Record<string, unknown>, name: string): Fn {
  const value = module[name];
  if (typeof value !== "function") throw new Error(`does not export ${name}`);
  return value as Fn;
}
const P = (name: string): Fn => from(tickets, name);

const url = process.env.OMEGA_TEST_POSTGRES_URL;
let cases = 0;
const pools: PostgresPool[] = [];
const schemas: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(pools.splice(0).map((pool) => pool.end().catch(() => undefined)));
  await Promise.all(schemas.splice(0).map((schema) => dropPostgresStudioRunStoreSchema(url!, schema)));
});

const runtime = (revision: number) => ({ deploymentId: "dep-1", revision, runtimeId: `runtime-${revision}`, incarnation: `boot-${revision}` });
type Rt = ReturnType<typeof runtime>;
/** The rows an elected owner leaves: an active lease, its admission ledger row and the admission itself. */
async function elect(pool: PostgresPool, identity: Rt, generation: number): Promise<void> {
  const key = runtimeKey(identity);
  await pool.query(`INSERT INTO studio_runtime_leases (identity, deployment_id, sequence, expires_at, phase) VALUES ($1, $2, 1, ${NOW_MS} + 60000, 'active')`, [key, identity.deploymentId]);
  await pool.query("INSERT INTO studio_admission_ledger (deployment_id, generation, identity) VALUES ($1, $2, $3)", [identity.deploymentId, generation, key]);
  await pool.query(`INSERT INTO studio_admission (deployment_id, generation, identity) VALUES ($1, $2, $3)
    ON CONFLICT (deployment_id) DO UPDATE SET generation = excluded.generation, identity = excluded.identity`, [identity.deploymentId, generation, key]);
}
async function admitted() {
  const schema = `omega_revision_tickets_${process.pid}_${String(cases += 1)}`;
  const first = await openPostgresPool(url!, schema, 4);
  pools.push(first);
  schemas.push(schema);
  await migratePostgresRunStore(first, schema);
  const second = await openPostgresPool(url!, schema, 4);
  pools.push(second);
  await migratePostgresRunStore(second, schema);
  await elect(first, runtime(1), 1);
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  return { first, second };
}
const issue = (requestId: string, extra: Record<string, unknown> = {}) => ({ deploymentId: "dep-1", requestId, runtime: runtime(1), bodyTimeoutMs: 30_000, ...extra });
const close = (switchId: string, extra: Record<string, unknown> = {}) => ({ deploymentId: "dep-1", switchId, expectedGeneration: 1, oldRuntime: runtime(1), ...extra });
const consume = (requestId: string, runId: string) => ({ deploymentId: "dep-1", requestId, work: { runId, attemptId: `attempt-${runId}`, request: { input: runId }, revisionDigest: "sha256:abc" } });
const ticket = async (pool: PostgresPool, requestId: string) => (await pool.query("SELECT * FROM studio_admission_tickets WHERE request_id = $1", [requestId])).rows[0];
const works = async (pool: PostgresPool) => (await pool.query("SELECT run_id FROM studio_revision_work ORDER BY run_id")).rows.map((row) => row.run_id);
const count = async (pool: PostgresPool, text: string) => Number((await pool.query(text)).rows[0]?.n);
const columns = async (pool: PostgresPool, table: string) => (await pool.query(
  "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1 ORDER BY ordinal_position", [table])).rows.map((c) => c.column_name);

describe.skipIf(url === undefined || url === "")("admission tickets and the switch barrier on Postgres (OMEGA_TEST_POSTGRES_URL)", () => {
  describe("ticket and barrier schema", () => {
    it("is created with the planned columns when a store opens (postgres)", async () => {
      P("issueAdmissionTicket");
      const { first } = await admitted();
      expect(await columns(first, "studio_revision_barrier")).toEqual(["deployment_id", "switch_id", "expected_generation", "old_identity", "state", "deadline_at"]);
      expect(await columns(first, "studio_admission_tickets")).toEqual([
        "deployment_id", "request_id", "switch_generation", "runtime_identity", "state", "created_at", "deadline_at", "run_id"]);
    });
  });

  describe("issue and barrier close", () => {
    it("ticket issuance and barrier close serialize across connections (postgres)", async () => {
      const issueAdmissionTicket = P("issueAdmissionTicket"), closeRevisionBarrier = P("closeRevisionBarrier"), releaseRevisionBarrier = P("releaseRevisionBarrier");
      const { first, second } = await admitted();
      expect(await issueAdmissionTicket(first, issue("req-1"))).toMatchObject({ issued: true, switchGeneration: 1 });
      // The close sees the ticket issued on the other pool as in flight, and from then on no ticket can be issued.
      expect(await closeRevisionBarrier(second, close("switch-1"))).toEqual({ closed: true, pendingTickets: 1 });
      expect(await issueAdmissionTicket(first, issue("req-2"))).toEqual({ issued: false, reason: "barrier" });
      expect(await ticket(second, "req-2")).toBeUndefined();
      expect(await closeRevisionBarrier(first, close("switch-2"))).toEqual({ closed: false, reason: "held", switchId: "switch-1" });
      expect(await releaseRevisionBarrier(first, { deploymentId: "dep-1", switchId: "switch-2" })).toBe(false);
      expect(await releaseRevisionBarrier(first, { deploymentId: "dep-1", switchId: "switch-1" })).toBe(true);
      expect(await releaseRevisionBarrier(first, { deploymentId: "dep-1", switchId: "switch-1" })).toBe(false);
      expect(await issueAdmissionTicket(second, issue("req-3"))).toMatchObject({ issued: true });
      // A later switch may close the barrier again; replaying the live switch is not a second close.
      expect(await closeRevisionBarrier(first, close("switch-4"))).toEqual({ closed: true, pendingTickets: 2 });
      expect(await closeRevisionBarrier(second, close("switch-4"))).toEqual({ closed: true, pendingTickets: 2 });
    });

    it("closes only against the exact admission generation and owner (postgres)", async () => {
      const closeRevisionBarrier = P("closeRevisionBarrier");
      const { first } = await admitted();
      expect(await closeRevisionBarrier(first, close("s", { expectedGeneration: 2 }))).toEqual({ closed: false, reason: "generation" });
      expect(await closeRevisionBarrier(first, close("s", { oldRuntime: runtime(2) }))).toEqual({ closed: false, reason: "generation" });
      expect(await count(first, "SELECT COUNT(*) AS n FROM studio_revision_barrier")).toBe(0);
    });

    it("gives a barrier a 30 second deadline and auto-releases an expired barrier on ticket issuance or new switch (postgres)", async () => {
      const closeRevisionBarrier = P("closeRevisionBarrier"), issueAdmissionTicket = P("issueAdmissionTicket");
      const { first } = await admitted();
      await closeRevisionBarrier(first, close("switch-1"));
      const row = (await first.query(`SELECT deadline_at - ${NOW_MS} AS left, state FROM studio_revision_barrier`)).rows[0]!;
      expect(Number(row.left)).toBeGreaterThan(25_000);
      expect(Number(row.left)).toBeLessThanOrEqual(30_000);
      expect(await issueAdmissionTicket(first, issue("during-hold"))).toEqual({ issued: false, reason: "barrier" });
      await first.query("UPDATE studio_revision_barrier SET deadline_at = 0");
      expect(await issueAdmissionTicket(first, issue("late"))).toMatchObject({ issued: true, switchGeneration: 1 });
      expect((await first.query("SELECT state FROM studio_revision_barrier")).rows[0]?.state).toBe("released");
      expect(await closeRevisionBarrier(first, close("switch-2"))).toMatchObject({ closed: true });
      await first.query("UPDATE studio_revision_barrier SET deadline_at = 0");
      expect(await closeRevisionBarrier(first, close("switch-3"))).toMatchObject({ closed: true });
      expect((await first.query("SELECT switch_id, state FROM studio_revision_barrier")).rows[0]).toEqual({ switch_id: "switch-3", state: "holding" });
    });

    it("issues a server-checked ticket: one per request id, owner and lease required, bounded body timeout (postgres)", async () => {
      const issueAdmissionTicket = P("issueAdmissionTicket");
      const { first, second } = await admitted();
      expect(await issueAdmissionTicket(first, issue("req-1"))).toMatchObject({ issued: true });
      expect(await issueAdmissionTicket(second, issue("req-1"))).toEqual({ issued: false, reason: "duplicate", state: "pending" });
      await expect(issueAdmissionTicket(first, issue("x", { runtime: runtime(2) }))).rejects.toThrow("Revision ownership lost");
      for (const bad of [{ bodyTimeoutMs: 0 }, { bodyTimeoutMs: 1.5 }, { bodyTimeoutMs: 3_600_001 }, { requestId: "" }]) await expect(issueAdmissionTicket(first, issue("y", bad))).rejects.toThrow();
      await first.query("UPDATE studio_runtime_leases SET expires_at = 0");
      await expect(issueAdmissionTicket(first, issue("expired"))).rejects.toThrow("Revision ownership lost");
      expect(await count(first, "SELECT COUNT(*) AS n FROM studio_admission_tickets")).toBe(1);
    });

    it("refuses a missing runtime identity with a typed error, not a property read on undefined (postgres)", async () => {
      const issueAdmissionTicket = P("issueAdmissionTicket"), closeRevisionBarrier = P("closeRevisionBarrier");
      const { first } = await admitted();
      await expect(issueAdmissionTicket(first, issue("r", { runtime: undefined }))).rejects.toThrow("Invalid admission ticket");
      await expect(closeRevisionBarrier(first, close("s", { oldRuntime: undefined }))).rejects.toThrow("Invalid admission ticket");
    });

    it("refuses every write while OMEGA_DEPLOY_REVISION_OVERLAP is not 1 (postgres)", async () => {
      const issueAdmissionTicket = P("issueAdmissionTicket"), closeRevisionBarrier = P("closeRevisionBarrier"), releaseRevisionBarrier = P("releaseRevisionBarrier");
      const cancelAdmissionTicket = P("cancelAdmissionTicket"), consumeAdmissionTicket = P("consumeAdmissionTicket");
      const { first } = await admitted();
      vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "0");
      const off = "Revision overlap is not enabled";
      await expect(issueAdmissionTicket(first, issue("r"))).rejects.toThrow(off);
      await expect(closeRevisionBarrier(first, close("s"))).rejects.toThrow(off);
      await expect(releaseRevisionBarrier(first, { deploymentId: "dep-1", switchId: "s" })).rejects.toThrow(off);
      await expect(cancelAdmissionTicket(first, { deploymentId: "dep-1", requestId: "r" })).rejects.toThrow(off);
      await expect(consumeAdmissionTicket(first, consume("r", "run"))).rejects.toThrow(off);
      expect(await count(first, "SELECT (SELECT COUNT(*) FROM studio_admission_tickets) + (SELECT COUNT(*) FROM studio_revision_barrier) AS n")).toBe(0);
    });
  });

  describe("ticket expiry and cancellation", () => {
    it("ticket expiry cannot erase an in-flight body (postgres)", async () => {
      const issueAdmissionTicket = P("issueAdmissionTicket"), closeRevisionBarrier = P("closeRevisionBarrier");
      const consumeAdmissionTicket = P("consumeAdmissionTicket"), pendingAdmissionTickets = P("pendingAdmissionTickets");
      const { first, second } = await admitted();
      await issueAdmissionTicket(first, issue("slow", { bodyTimeoutMs: 1_000 }));
      await first.query("UPDATE studio_admission_tickets SET deadline_at = 0");
      // Past its deadline the ticket is still pending, still counted by a switch, and its body can still be accepted.
      expect(await pendingAdmissionTickets(second, "dep-1")).toMatchObject([{ requestId: "slow", expired: true }]);
      expect(await closeRevisionBarrier(second, close("switch-1"))).toEqual({ closed: true, pendingTickets: 1 });
      expect((await ticket(first, "slow"))?.state).toBe("pending");
      expect(await consumeAdmissionTicket(first, consume("slow", "run-slow"))).toMatchObject({ consumed: true });
      expect(await works(second)).toEqual(["run-slow"]);
    });

    it("cancels a pending ticket only when asked, once (postgres)", async () => {
      const issueAdmissionTicket = P("issueAdmissionTicket"), cancelAdmissionTicket = P("cancelAdmissionTicket");
      const consumeAdmissionTicket = P("consumeAdmissionTicket"), pendingAdmissionTickets = P("pendingAdmissionTickets");
      const { first, second } = await admitted();
      await issueAdmissionTicket(first, issue("req-1"));
      expect(await cancelAdmissionTicket(second, { deploymentId: "dep-1", requestId: "req-1" })).toBe(true);
      expect(await cancelAdmissionTicket(first, { deploymentId: "dep-1", requestId: "req-1" })).toBe(false);
      expect((await ticket(first, "req-1"))?.state).toBe("cancelled");
      expect(await pendingAdmissionTickets(first, "dep-1")).toEqual([]);
      expect(await consumeAdmissionTicket(first, consume("req-1", "run-1"))).toEqual({ consumed: false, reason: "not_pending" });
      expect(await works(first)).toEqual([]);
    });
  });

  describe("consume", () => {
    it("consume commits ticket and accepted reservation together (postgres)", async () => {
      const issueAdmissionTicket = P("issueAdmissionTicket"), consumeAdmissionTicket = P("consumeAdmissionTicket");
      const { first, second } = await admitted();
      await issueAdmissionTicket(first, issue("req-1"));
      const result = await consumeAdmissionTicket(first, consume("req-1", "run-1"));
      expect(result).toMatchObject({ consumed: true });
      expect(typeof result.acceptedAt).toBe("number");
      // Both rows are visible together to the other pool.
      expect(await ticket(second, "req-1")).toMatchObject({ state: "consumed", run_id: "run-1" });
      expect((await second.query("SELECT run_id, admitted_generation, runtime_identity, state FROM studio_revision_work")).rows).toEqual([
        { run_id: "run-1", admitted_generation: 1, runtime_identity: JSON.stringify(runtime(1)), state: "queued" }]);
      expect(await consumeAdmissionTicket(second, consume("req-1", "run-2"))).toEqual({ consumed: false, reason: "not_pending" });
    });

    it("rolls the ticket back when the reservation cannot commit (postgres)", async () => {
      const issueAdmissionTicket = P("issueAdmissionTicket"), consumeAdmissionTicket = P("consumeAdmissionTicket");
      const { first, second } = await admitted();
      await issueAdmissionTicket(first, issue("req-1"));
      await first.query("CREATE FUNCTION boom() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'boom'; END $$");
      await first.query("CREATE TRIGGER boom BEFORE INSERT ON studio_revision_work FOR EACH ROW EXECUTE FUNCTION boom()");
      // The store reports a database failure by its SQLSTATE only (P0001, a raised exception), never the statement's text.
      await expect(consumeAdmissionTicket(first, consume("req-1", "run-1"))).rejects.toThrow(PostgresStudioRunStoreError);
      await expect(consumeAdmissionTicket(first, consume("req-1", "run-1"))).rejects.toThrow("SQLSTATE P0001");
      expect(await ticket(second, "req-1")).toMatchObject({ state: "pending", run_id: null });
      expect(await works(second)).toEqual([]);
    });

    it("leaves the ticket pending when the run id is taken, and when the deployment is stopped (postgres)", async () => {
      const issueAdmissionTicket = P("issueAdmissionTicket"), consumeAdmissionTicket = P("consumeAdmissionTicket");
      const writeDeploymentControl = from(control, "writeDeploymentControl");
      const { first } = await admitted();
      await first.query(`INSERT INTO studio_revision_work (deployment_id, run_id, runtime_identity, admitted_generation, attempt_id, request_json, revision_digest, accepted_at, state)
        VALUES ('dep-1', 'taken', $1, 1, 'a', '{}', 'd', ${NOW_MS}, 'queued')`, [runtimeKey(runtime(1))]);
      await issueAdmissionTicket(first, issue("req-1"));
      expect(await consumeAdmissionTicket(first, consume("req-1", "taken"))).toEqual({ consumed: false, reason: "duplicate" });
      await writeDeploymentControl(first, { deploymentId: "dep-1", runtime: runtime(1), expectedVersion: 0, mode: "stopped", actor: "op" });
      expect(await consumeAdmissionTicket(first, consume("req-1", "fresh"))).toEqual({ consumed: false, reason: "stopped" });
      expect((await ticket(first, "req-1"))?.state).toBe("pending");
      expect(await works(first)).toEqual(["taken"]);
    });

    it("lets the old runtime finish a ticket it holds while the barrier holds, and refuses it once admission moved on (postgres)", async () => {
      const issueAdmissionTicket = P("issueAdmissionTicket"), closeRevisionBarrier = P("closeRevisionBarrier"), consumeAdmissionTicket = P("consumeAdmissionTicket");
      const { first, second } = await admitted();
      await issueAdmissionTicket(first, issue("req-1"));
      await issueAdmissionTicket(first, issue("req-2"));
      await closeRevisionBarrier(second, close("switch-1"));
      expect(await consumeAdmissionTicket(first, consume("req-1", "run-1"))).toMatchObject({ consumed: true });
      // A cutover waits for zero pending tickets, so admission moves on by a same-revision re-election.
      const restarted = { ...runtime(1), runtimeId: "runtime-1-restart", incarnation: "boot-1-restart" };
      await elect(second, restarted, 2);
      await expect(consumeAdmissionTicket(first, consume("req-2", "run-2"))).rejects.toThrow("Revision ownership lost");
      expect((await ticket(first, "req-2"))?.state).toBe("pending");
      expect(await works(first)).toEqual(["run-1"]);
    });

    it("refuses an unknown ticket, and work that is not replayable, without a write (postgres)", async () => {
      const consumeAdmissionTicket = P("consumeAdmissionTicket"), issueAdmissionTicket = P("issueAdmissionTicket");
      const { first } = await admitted();
      expect(await consumeAdmissionTicket(first, consume("missing", "run-1"))).toEqual({ consumed: false, reason: "not_pending" });
      await issueAdmissionTicket(first, issue("req-1"));
      await expect(consumeAdmissionTicket(first, { ...consume("req-1", "run-1"), work: { ...consume("req-1", "run-1").work, request: { run: () => 1 } } })).rejects.toThrow();
      expect((await ticket(first, "req-1"))?.state).toBe("pending");
      expect(await works(first)).toEqual([]);
    });
  });

  describe("settlement, acceptance and barrier completion", () => {
    it("settles a pending ticket once: accepted is consumed, refused is cancelled (postgres)", async () => {
      const issueAdmissionTicket = P("issueAdmissionTicket"), settleAdmissionTicket = P("settleAdmissionTicket");
      const { first, second } = await admitted();
      await issueAdmissionTicket(first, issue("req-1"));
      await issueAdmissionTicket(first, issue("req-2"));
      expect(await settleAdmissionTicket(second, { deploymentId: "dep-1", requestId: "req-1", accepted: true })).toBe(true);
      expect(await settleAdmissionTicket(first, { deploymentId: "dep-1", requestId: "req-1", accepted: false })).toBe(false);
      expect(await settleAdmissionTicket(first, { deploymentId: "dep-1", requestId: "req-2", accepted: false })).toBe(true);
      expect((await ticket(first, "req-1"))?.state).toBe("consumed");
      expect((await ticket(first, "req-2"))?.state).toBe("cancelled");
    });

    it("accepts the ticket of the same runtime inside the caller's transaction, recording the run (postgres)", async () => {
      const issueAdmissionTicket = P("issueAdmissionTicket"), acceptAdmissionTicket = P("acceptAdmissionTicket");
      const { first } = await admitted();
      await issueAdmissionTicket(first, issue("req-1"));
      const client = await first.connect();
      try {
        const sql = (text: string, values?: readonly unknown[]) => client.query(text, values);
        await sql("BEGIN");
        expect(await acceptAdmissionTicket(sql, runtime(2), "req-1", "run-x")).toBe(false);
        expect(await acceptAdmissionTicket(sql, runtime(1), "req-1", "run-1")).toBe(true);
        expect(await acceptAdmissionTicket(sql, runtime(1), "req-1", "run-1")).toBe(false);
        await sql("COMMIT");
      } finally {
        client.release();
      }
      expect(await ticket(first, "req-1")).toMatchObject({ state: "consumed", run_id: "run-1" });
    });

    it("completes a barrier when no ticket is pending, waits before its deadline and aborts after it (postgres)", async () => {
      const issueAdmissionTicket = P("issueAdmissionTicket"), closeRevisionBarrier = P("closeRevisionBarrier");
      const completeRevisionBarrier = P("completeRevisionBarrier"), cancelAdmissionTicket = P("cancelAdmissionTicket");
      const { first, second } = await admitted();
      const switch1 = { deploymentId: "dep-1", switchId: "switch-1" };
      expect(await completeRevisionBarrier(first, switch1)).toEqual({ state: "released" });
      await issueAdmissionTicket(first, issue("req-1"));
      await closeRevisionBarrier(first, close("switch-1"));
      expect(await completeRevisionBarrier(second, switch1)).toEqual({ state: "waiting", pendingTickets: 1 });
      await first.query("UPDATE studio_revision_barrier SET deadline_at = 0");
      expect(await completeRevisionBarrier(second, switch1)).toEqual({ state: "aborted", pendingTickets: 1 });
      expect((await first.query("SELECT state FROM studio_revision_barrier")).rows[0]?.state).toBe("released");
      await closeRevisionBarrier(first, close("switch-2"));
      await cancelAdmissionTicket(first, { deploymentId: "dep-1", requestId: "req-1" });
      expect(await completeRevisionBarrier(first, { deploymentId: "dep-1", switchId: "switch-2" })).toEqual({ state: "ready" });
    });
  });
});
