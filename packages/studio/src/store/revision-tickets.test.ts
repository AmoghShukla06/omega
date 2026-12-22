// Ticket and barrier storage primitive. Two real SQLite connections on one file, with revision overlap on (the default; OMEGA_DEPLOY_REVISION_OVERLAP=0 turns it off).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioDevStore } from "./dev-store.js";
import { reserveRevisionWork } from "./revision-work.js";

const load = () => import("./revision-tickets.js");
const dirs: string[] = [];
const stores: StudioDevStore[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const store of stores.splice(0).reverse()) store.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
const runtime = (revision: number) => ({ deploymentId: "dep-1", revision, runtimeId: `runtime-${revision}`, incarnation: `boot-${revision}` });
async function admitted() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-revision-tickets-"));
  dirs.push(dir);
  const file = path.join(dir, "studio.sqlite");
  const open = async (revision: number) => {
    const store = await StudioDevStore.open({ location: file, runEvents: { environment: "preview", revision } });
    stores.push(store);
    return store;
  };
  const first = await open(1), second = await open(2);
  first.revisionOwnership.register(runtime(1), 60_000);
  first.revisionOwnership.activate(runtime(1), 0, 1);
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  return { first, second };
}
const issue = (requestId: string, extra: Record<string, unknown> = {}) => ({ deploymentId: "dep-1", requestId, runtime: runtime(1), bodyTimeoutMs: 30_000, ...extra });
const close = (switchId: string, extra: Record<string, unknown> = {}) => ({ deploymentId: "dep-1", switchId, expectedGeneration: 1, oldRuntime: runtime(1), ...extra });
const consume = (requestId: string, runId: string) => ({ deploymentId: "dep-1", requestId, work: { runId, attemptId: `attempt-${runId}`, request: { input: runId }, revisionDigest: "sha256:abc" } });
const ticket = (store: StudioDevStore, requestId: string) => store.sqlite.prepare("SELECT * FROM studio_admission_tickets WHERE request_id = ?").get(requestId);
const works = (store: StudioDevStore) => store.sqlite.prepare("SELECT run_id FROM studio_revision_work ORDER BY run_id").all().map((row) => row.run_id);

describe("ticket and barrier schema", () => {
  it("is created with the planned columns when a store opens", async () => {
    const { first } = await admitted();
    expect(first.sqlite.prepare("PRAGMA table_info(studio_revision_barrier)").all().map((c) => c.name)).toEqual(["deployment_id", "switch_id", "expected_generation", "old_identity", "state", "deadline_at"]);
    expect(first.sqlite.prepare("PRAGMA table_info(studio_admission_tickets)").all().map((c) => c.name)).toEqual([
      "deployment_id", "request_id", "switch_generation", "runtime_identity", "state", "created_at", "deadline_at", "run_id"]);
  });
});

describe("issue and barrier close", () => {
  it("ticket issuance and barrier close serialize across connections", async () => {
    const { issueAdmissionTicket, closeRevisionBarrier, releaseRevisionBarrier } = await load();
    const { first, second } = await admitted();
    expect(issueAdmissionTicket(first.sqlite, issue("req-1"))).toMatchObject({ issued: true, switchGeneration: 1 });
    // The close sees the ticket issued on the other connection as in flight, and from then on no ticket can be issued.
    expect(closeRevisionBarrier(second.sqlite, close("switch-1"))).toEqual({ closed: true, pendingTickets: 1 });
    expect(issueAdmissionTicket(first.sqlite, issue("req-2"))).toEqual({ issued: false, reason: "barrier" });
    expect(ticket(second, "req-2")).toBeUndefined();
    expect(closeRevisionBarrier(first.sqlite, close("switch-2"))).toEqual({ closed: false, reason: "held", switchId: "switch-1" });
    expect(releaseRevisionBarrier(first.sqlite, { deploymentId: "dep-1", switchId: "switch-2" })).toBe(false);
    expect(releaseRevisionBarrier(first.sqlite, { deploymentId: "dep-1", switchId: "switch-1" })).toBe(true);
    expect(releaseRevisionBarrier(first.sqlite, { deploymentId: "dep-1", switchId: "switch-1" })).toBe(false);
    expect(issueAdmissionTicket(second.sqlite, issue("req-3"))).toMatchObject({ issued: true });
    // A later switch may close the barrier again; replaying the live switch is not a second close.
    expect(closeRevisionBarrier(first.sqlite, close("switch-4"))).toEqual({ closed: true, pendingTickets: 2 });
    expect(closeRevisionBarrier(second.sqlite, close("switch-4"))).toEqual({ closed: true, pendingTickets: 2 });
  });

  it("closes only against the exact admission generation and owner", async () => {
    const { closeRevisionBarrier } = await load();
    const { first } = await admitted();
    expect(closeRevisionBarrier(first.sqlite, close("s", { expectedGeneration: 2 }))).toEqual({ closed: false, reason: "generation" });
    expect(closeRevisionBarrier(first.sqlite, close("s", { oldRuntime: runtime(2) }))).toEqual({ closed: false, reason: "generation" });
    expect(first.sqlite.prepare("SELECT COUNT(*) AS n FROM studio_revision_barrier").get()?.n).toBe(0);
  });

  it("gives a barrier a 30 second deadline and auto-releases an expired barrier on ticket issuance or new switch", async () => {
    const { closeRevisionBarrier, issueAdmissionTicket } = await load();
    const { first } = await admitted();
    closeRevisionBarrier(first.sqlite, close("switch-1"));
    const row = first.sqlite.prepare("SELECT deadline_at - CAST(unixepoch('subsec') * 1000 AS INTEGER) AS left, state FROM studio_revision_barrier").get()!;
    expect(Number(row.left)).toBeGreaterThan(25_000);
    expect(Number(row.left)).toBeLessThanOrEqual(30_000);
    expect(issueAdmissionTicket(first.sqlite, issue("during-hold"))).toEqual({ issued: false, reason: "barrier" });
    // Once past deadline (e.g. deploy process SIGKILLed mid-cutover), ticket issuance auto-releases and succeeds.
    first.sqlite.exec("UPDATE studio_revision_barrier SET deadline_at = 0");
    expect(issueAdmissionTicket(first.sqlite, issue("late"))).toMatchObject({ issued: true, switchGeneration: 1 });
    expect(first.sqlite.prepare("SELECT state FROM studio_revision_barrier").get()?.state).toBe("released");
    // A subsequent switch also recovers an expired orphaned barrier cleanly.
    expect(closeRevisionBarrier(first.sqlite, close("switch-2"))).toMatchObject({ closed: true });
    first.sqlite.exec("UPDATE studio_revision_barrier SET deadline_at = 0");
    expect(closeRevisionBarrier(first.sqlite, close("switch-3"))).toMatchObject({ closed: true });
    expect(first.sqlite.prepare("SELECT switch_id, state FROM studio_revision_barrier").get()).toEqual({ switch_id: "switch-3", state: "holding" });
  });

  it("issues a server-checked ticket: one per request id, owner and lease required, bounded body timeout", async () => {
    const { issueAdmissionTicket } = await load();
    const { first, second } = await admitted();
    expect(issueAdmissionTicket(first.sqlite, issue("req-1"))).toMatchObject({ issued: true });
    expect(issueAdmissionTicket(second.sqlite, issue("req-1"))).toEqual({ issued: false, reason: "duplicate", state: "pending" });
    expect(() => issueAdmissionTicket(first.sqlite, issue("x", { runtime: runtime(2) }))).toThrow("Revision ownership lost");
    for (const bad of [{ bodyTimeoutMs: 0 }, { bodyTimeoutMs: 1.5 }, { bodyTimeoutMs: 3_600_001 }, { requestId: "" }]) expect(() => issueAdmissionTicket(first.sqlite, issue("y", bad))).toThrow();
    first.sqlite.exec("UPDATE studio_runtime_leases SET expires_at = 0");
    expect(() => issueAdmissionTicket(first.sqlite, issue("expired"))).toThrow("Revision ownership lost");
    expect(first.sqlite.prepare("SELECT COUNT(*) AS n FROM studio_admission_tickets").get()?.n).toBe(1);
  });

  it("refuses a missing runtime identity with a typed error, not a property read on undefined", async () => {
    const { issueAdmissionTicket, closeRevisionBarrier } = await load();
    const { first } = await admitted();
    expect(() => issueAdmissionTicket(first.sqlite, issue("r", { runtime: undefined }))).toThrow("Invalid admission ticket");
    expect(() => closeRevisionBarrier(first.sqlite, close("s", { oldRuntime: undefined }))).toThrow("Invalid admission ticket");
  });

  it("refuses every write while OMEGA_DEPLOY_REVISION_OVERLAP is not 1", async () => {
    const { issueAdmissionTicket, closeRevisionBarrier, releaseRevisionBarrier, cancelAdmissionTicket, consumeAdmissionTicket } = await load();
    const { first } = await admitted();
    vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "0");
    const off = "Revision overlap is not enabled";
    expect(() => issueAdmissionTicket(first.sqlite, issue("r"))).toThrow(off);
    expect(() => closeRevisionBarrier(first.sqlite, close("s"))).toThrow(off);
    expect(() => releaseRevisionBarrier(first.sqlite, { deploymentId: "dep-1", switchId: "s" })).toThrow(off);
    expect(() => cancelAdmissionTicket(first.sqlite, { deploymentId: "dep-1", requestId: "r" })).toThrow(off);
    expect(() => consumeAdmissionTicket(first.sqlite, consume("r", "run"))).toThrow(off);
    expect(first.sqlite.prepare("SELECT (SELECT COUNT(*) FROM studio_admission_tickets) + (SELECT COUNT(*) FROM studio_revision_barrier) AS n").get()?.n).toBe(0);
  });
});

describe("ticket expiry and cancellation", () => {
  it("ticket expiry cannot erase an in-flight body", async () => {
    const { issueAdmissionTicket, closeRevisionBarrier, consumeAdmissionTicket, pendingAdmissionTickets } = await load();
    const { first, second } = await admitted();
    issueAdmissionTicket(first.sqlite, issue("slow", { bodyTimeoutMs: 1_000 }));
    first.sqlite.exec("UPDATE studio_admission_tickets SET deadline_at = 0");
    // Past its deadline the ticket is still pending, still counted by a switch, and its body can still be accepted.
    expect(pendingAdmissionTickets(second.sqlite, "dep-1")).toMatchObject([{ requestId: "slow", expired: true }]);
    expect(closeRevisionBarrier(second.sqlite, close("switch-1"))).toEqual({ closed: true, pendingTickets: 1 });
    expect(ticket(first, "slow")?.state).toBe("pending");
    expect(consumeAdmissionTicket(first.sqlite, consume("slow", "run-slow"))).toMatchObject({ consumed: true });
    expect(works(second)).toEqual(["run-slow"]);
  });

  it("cancels a pending ticket only when asked, once", async () => {
    const { issueAdmissionTicket, cancelAdmissionTicket, consumeAdmissionTicket, pendingAdmissionTickets } = await load();
    const { first, second } = await admitted();
    issueAdmissionTicket(first.sqlite, issue("req-1"));
    expect(cancelAdmissionTicket(second.sqlite, { deploymentId: "dep-1", requestId: "req-1" })).toBe(true);
    expect(cancelAdmissionTicket(first.sqlite, { deploymentId: "dep-1", requestId: "req-1" })).toBe(false);
    expect(ticket(first, "req-1")?.state).toBe("cancelled");
    expect(pendingAdmissionTickets(first.sqlite, "dep-1")).toEqual([]);
    expect(consumeAdmissionTicket(first.sqlite, consume("req-1", "run-1"))).toEqual({ consumed: false, reason: "not_pending" });
    expect(works(first)).toEqual([]);
  });
});

describe("consume", () => {
  it("consume commits ticket and accepted reservation together", async () => {
    const { issueAdmissionTicket, consumeAdmissionTicket } = await load();
    const { first, second } = await admitted();
    issueAdmissionTicket(first.sqlite, issue("req-1"));
    const result = consumeAdmissionTicket(first.sqlite, consume("req-1", "run-1"));
    expect(result).toMatchObject({ consumed: true });
    // Both rows are visible together to the other connection.
    expect(ticket(second, "req-1")).toMatchObject({ state: "consumed", run_id: "run-1" });
    expect(second.sqlite.prepare("SELECT run_id, admitted_generation, runtime_identity, state FROM studio_revision_work").all()).toEqual([
      { run_id: "run-1", admitted_generation: 1, runtime_identity: JSON.stringify(runtime(1)), state: "queued" }]);
    expect(consumeAdmissionTicket(second.sqlite, consume("req-1", "run-2"))).toEqual({ consumed: false, reason: "not_pending" });
  });

  it("rolls the ticket back when the reservation cannot commit", async () => {
    const { issueAdmissionTicket, consumeAdmissionTicket } = await load();
    const { first, second } = await admitted();
    issueAdmissionTicket(first.sqlite, issue("req-1"));
    first.sqlite.exec("CREATE TRIGGER boom BEFORE INSERT ON studio_revision_work BEGIN SELECT RAISE(ABORT, 'boom'); END");
    expect(() => consumeAdmissionTicket(first.sqlite, consume("req-1", "run-1"))).toThrow("boom");
    expect(ticket(second, "req-1")).toMatchObject({ state: "pending", run_id: null });
    expect(works(second)).toEqual([]);
  });

  it("leaves the ticket pending when the run id is taken, and when the deployment is stopped", async () => {
    const { issueAdmissionTicket, consumeAdmissionTicket } = await load();
    const { writeDeploymentControl } = await import("./revision-control.js");
    const { first } = await admitted();
    reserveRevisionWork(first.sqlite, { deploymentId: "dep-1", runId: "taken", runtime: runtime(1), admittedGeneration: 1, attemptId: "a", request: {}, revisionDigest: "d" });
    issueAdmissionTicket(first.sqlite, issue("req-1"));
    expect(consumeAdmissionTicket(first.sqlite, consume("req-1", "taken"))).toEqual({ consumed: false, reason: "duplicate" });
    writeDeploymentControl(first.sqlite, { deploymentId: "dep-1", runtime: runtime(1), expectedVersion: 0, mode: "stopped", actor: "op" });
    expect(consumeAdmissionTicket(first.sqlite, consume("req-1", "fresh"))).toEqual({ consumed: false, reason: "stopped" });
    expect(ticket(first, "req-1")?.state).toBe("pending");
    expect(works(first)).toEqual(["taken"]);
  });

  it("lets the old runtime finish a ticket it holds while the barrier holds, and refuses it once admission moved on", async () => {
    const { issueAdmissionTicket, closeRevisionBarrier, consumeAdmissionTicket } = await load();
    const { first, second } = await admitted();
    issueAdmissionTicket(first.sqlite, issue("req-1"));
    issueAdmissionTicket(first.sqlite, issue("req-2"));
    closeRevisionBarrier(second.sqlite, close("switch-1"));
    expect(consumeAdmissionTicket(first.sqlite, consume("req-1", "run-1"))).toMatchObject({ consumed: true });
    // A cutover waits for zero pending tickets, so admission moves on by a same-revision re-election.
    const restarted = { ...runtime(1), runtimeId: "runtime-1-restart", incarnation: "boot-1-restart" };
    second.revisionOwnership.register(restarted, 60_000);
    second.revisionOwnership.activate(restarted, 1, 1);
    expect(() => consumeAdmissionTicket(first.sqlite, consume("req-2", "run-2"))).toThrow("Revision ownership lost");
    expect(ticket(first, "req-2")?.state).toBe("pending");
    expect(works(first)).toEqual(["run-1"]);
  });

  it("refuses an unknown ticket, and work that is not replayable, without a write", async () => {
    const { consumeAdmissionTicket, issueAdmissionTicket } = await load();
    const { first } = await admitted();
    expect(consumeAdmissionTicket(first.sqlite, consume("missing", "run-1"))).toEqual({ consumed: false, reason: "not_pending" });
    issueAdmissionTicket(first.sqlite, issue("req-1"));
    expect(() => consumeAdmissionTicket(first.sqlite, { ...consume("req-1", "run-1"), work: { ...consume("req-1", "run-1").work, request: { run: () => 1 } } })).toThrow();
    expect(ticket(first, "req-1")?.state).toBe("pending");
    expect(works(first)).toEqual([]);
  });

  it("atomically releases a holding barrier for the committed generation so the new revision issues tickets immediately", async () => {
    const { closeRevisionBarrier, issueAdmissionTicket } = await load();
    const { first, second } = await admitted();
    expect(closeRevisionBarrier(first.sqlite, close("switch-commit"))).toEqual({ closed: true, pendingTickets: 0 });
    expect(issueAdmissionTicket(first.sqlite, issue("blocked-old"))).toEqual({ issued: false, reason: "barrier" });
    second.revisionOwnership.register(runtime(2), 60_000);
    expect(second.revisionOwnership.activate(runtime(2), 1, 1)).toBe(2);
    expect(first.sqlite.prepare("SELECT state FROM studio_revision_barrier WHERE deployment_id = 'dep-1'").get()?.state).toBe("released");
    expect(issueAdmissionTicket(second.sqlite, issue("new-req", { runtime: runtime(2) }))).toMatchObject({ issued: true, switchGeneration: 2 });
  });

  it("auto-releases expired holding barriers in Postgres issueAdmissionTicket and closeRevisionBarrier helpers", async () => {
    const pgTickets = await import("../runs/postgres-revision-tickets.js");
    const { runtimeKey } = await import("./revision-ownership.js");
    const rt = runtime(1);
    const key = runtimeKey(rt)!;
    const queries: string[] = [];
    let barrierState: "holding" | "released" = "holding";
    let barrierExpired = true;
    const client = {
      query: async (sql: string) => {
        queries.push(sql);
        if (/^(?:BEGIN|COMMIT|ROLLBACK|SELECT pg_advisory_xact_lock)/.test(sql)) return { rows: [], rowCount: 0 };
        if (sql.includes("UPDATE studio_revision_barrier SET state = 'released'") && sql.includes("deadline_at <=")) {
          if (barrierState === "holding" && barrierExpired) {
            barrierState = "released";
            return { rows: [], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        }
        if (sql.includes("SELECT 1 FROM studio_revision_barrier WHERE deployment_id = $1 AND state = 'holding'")) {
          return { rows: barrierState === "holding" ? [{ "?column?": 1 }] : [], rowCount: barrierState === "holding" ? 1 : 0 };
        }
        if (sql.includes("SELECT switch_id FROM studio_revision_barrier WHERE deployment_id = $1 AND state = 'holding'")) {
          return { rows: barrierState === "holding" ? [{ switch_id: "old-switch" }] : [], rowCount: barrierState === "holding" ? 1 : 0 };
        }
        if (sql.includes("INSERT INTO studio_revision_barrier")) {
          barrierState = "holding";
          barrierExpired = false;
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes("SELECT generation, identity FROM studio_admission")) return { rows: [{ generation: 1, identity: key }], rowCount: 1 };
        if (sql.includes("SELECT generation FROM studio_admission")) return { rows: [{ generation: 1 }], rowCount: 1 };
        if (sql.includes("SELECT 1 FROM studio_runtime_leases")) return { rows: [{ "?column?": 1 }], rowCount: 1 };
        if (sql.includes("SELECT 1 FROM studio_admission")) return { rows: [{ "?column?": 1 }], rowCount: 1 };
        if (sql.includes("SELECT state FROM studio_admission_tickets")) return { rows: [], rowCount: 0 };
        if (sql.includes("INSERT INTO studio_admission_tickets")) return { rows: [{ deadline_at: Date.now() + 30_000 }], rowCount: 1 };
        if (sql.includes("SELECT COUNT(*) AS n FROM studio_admission_tickets")) return { rows: [{ n: "0" }], rowCount: 1 };
        return { rows: [], rowCount: 0 };
      },
      on: () => undefined,
      off: () => undefined,
      removeListener: () => undefined,
      release: () => undefined
    };
    const pool = { connect: async () => client, query: client.query, end: async () => undefined };

    // Expired holding barrier is auto-released before issuing a ticket.
    const issued = await pgTickets.issueAdmissionTicket(pool as never, { deploymentId: "dep-1", requestId: "pg-req-1", runtime: rt, bodyTimeoutMs: 30_000 });
    expect(issued).toMatchObject({ issued: true, switchGeneration: 1 });
    expect(barrierState).toBe("released");

    // Expired holding barrier is also auto-released when a new switch closes the barrier.
    barrierState = "holding";
    barrierExpired = true;
    const closed = await pgTickets.closeRevisionBarrier(pool as never, { deploymentId: "dep-1", switchId: "pg-switch-2", expectedGeneration: 1, oldRuntime: rt });
    expect(closed).toEqual({ closed: true, pendingTickets: 0 });
    expect(barrierState).toBe("holding");
    expect(queries.filter((q) => q.includes("UPDATE studio_revision_barrier SET state = 'released'") && q.includes("deadline_at <=")).length).toBe(2);
  });
});
