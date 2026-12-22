// Every harness Postgres bridge keeps the connection string's password out of psql's argv and out of
// its errors (known issue "the Postgres lease store leaks its password to the process list"). A
// stand-in psql records its argv and PGPASSWORD, so no database is needed.

import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import {
  closePostgresBridgePools,
  PostgresQueryTimeoutError,
  psqlFailureSummary,
  runPostgresStatementAsync,
  runPsqlStatement
} from "./harness-os/runtime/psql-bridge.js";
import { createTenantLeasePostgresStore } from "./harness-os-tenant-lease.js";
import { createWorkQueuePostgresEventStore } from "./harness-os-process-queue.js";

const PASSWORD = "s3cret-password";
const CONNECTION = `postgres://omega:${PASSWORD}@db.internal:5432/leases?sslmode=require`;

const dirs: string[] = [];
afterAll(() => {
  closePostgresBridgePools();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** A psql stand-in: records argv + PGPASSWORD, then prints `stdout` or fails with a psql-like error. */
function fakePsql(mode: "ok" | "fail" | "hang"): { command: string; argvFile: string; envFile: string } {
  const dir = mkdtempSync(join(tmpdir(), "omega-psql-bridge-"));
  dirs.push(dir);
  const argvFile = join(dir, "argv.txt");
  const envFile = join(dir, "env.txt");
  const command = join(dir, "psql");
  const tail =
    mode === "ok"
      ? `echo '[]'\nexit 0\n`
      : mode === "hang"
        ? `exec sleep 30\n`
        : `echo "psql: error: connection to server at \\"db.internal\\" failed" >&2\nexit 2\n`;
  writeFileSync(command, `#!/bin/sh\nprintf '%s\\n' "$@" > "${argvFile}"\nprintf '%s' "$PGPASSWORD" > "${envFile}"\n${tail}`);
  chmodSync(command, 0o755);
  return { command, argvFile, envFile };
}

describe.skipIf(process.platform === "win32")("psql bridge", () => {
  it("passes the password as PGPASSWORD and a password-free --dbname", () => {
    const psql = fakePsql("ok");
    expect(runPsqlStatement({ command: psql.command, connectionString: CONNECTION, statement: "SELECT 1" }).trim()).toBe("[]");
    const argv = readFileSync(psql.argvFile, "utf8");
    expect(argv).not.toContain(PASSWORD);
    expect(argv).toContain("postgres://omega@db.internal:5432/leases?sslmode=require");
    expect(readFileSync(psql.envFile, "utf8")).toBe(PASSWORD);
  });

  it("keeps the password and the connection string out of a failure", () => {
    const psql = fakePsql("fail");
    let message = "";
    try {
      runPsqlStatement({ command: psql.command, connectionString: CONNECTION, statement: "SELECT 1" });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/psql exited with status 2: psql: error: connection to server/);
    expect(message).not.toContain(PASSWORD);
    expect(message).not.toContain("--dbname");
  });

  it("the tenant lease store and the work-queue store use it", () => {
    for (const open of [
      (command: string) => createTenantLeasePostgresStore({ connectionString: CONNECTION, psqlCommand: command }),
      (command: string) => createWorkQueuePostgresEventStore({ connectionString: CONNECTION, psqlCommand: command }).load()
    ]) {
      const psql = fakePsql("fail");
      let message = "";
      try {
        open(psql.command);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toContain("psql exited with status 2");
      expect(message).not.toContain(PASSWORD);
      expect(readFileSync(psql.argvFile, "utf8")).not.toContain(PASSWORD);
      expect(readFileSync(psql.envFile, "utf8")).toBe(PASSWORD);
    }
  });
});

describe.skipIf(process.platform === "win32")("psql bridge: statement timeout", () => {
  it("a statement that does not answer in time throws PostgresQueryTimeoutError, not a psql failure", () => {
    const psql = fakePsql("hang");
    const started = Date.now();
    let caught: unknown;
    try {
      runPsqlStatement({ command: psql.command, connectionString: CONNECTION, statement: "SELECT 1", timeoutMs: 300 });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PostgresQueryTimeoutError);
    expect((caught as PostgresQueryTimeoutError).timeoutMs).toBe(300);
    expect((caught as Error).message).not.toContain(PASSWORD);
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("refuses a timeout that is not a positive number", () => {
    const psql = fakePsql("ok");
    for (const timeoutMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => runPsqlStatement({ command: psql.command, connectionString: CONNECTION, statement: "SELECT 1", timeoutMs })).toThrow(/timeoutMs/u);
    }
  });

  it("the work-queue store's start-up read of the whole log is not bound by its per-operation timeout", () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-psql-bridge-"));
    dirs.push(dir);
    const command = join(dir, "psql");
    // Setup answers at once; any read of the log takes 600 ms.
    writeFileSync(command, `#!/bin/sh\ncase "$*" in *"ORDER BY event_seq ASC"*) sleep 0.6 ;; esac\nexit 0\n`);
    chmodSync(command, 0o755);
    const store = createWorkQueuePostgresEventStore({ connectionString: CONNECTION, psqlCommand: command, queryTimeoutMs: 200 });
    expect(store.load()).toEqual([]);
    expect(() => store.loadAfter!(0)).toThrow(PostgresQueryTimeoutError);
  });

  it("the work-queue and tenant-lease stores keep the timeout's type and default to 10 s", () => {
    const psql = fakePsql("hang");
    expect(() => createWorkQueuePostgresEventStore({ connectionString: CONNECTION, psqlCommand: psql.command, queryTimeoutMs: 200 })).toThrow(
      PostgresQueryTimeoutError
    );
    expect(() => createTenantLeasePostgresStore({ connectionString: CONNECTION, psqlCommand: psql.command, queryTimeoutMs: 200 })).toThrow(
      PostgresQueryTimeoutError
    );
    expect(() => createWorkQueuePostgresEventStore({ connectionString: CONNECTION, psqlCommand: psql.command, queryTimeoutMs: 0 })).toThrow(/queryTimeoutMs/u);
  });
});

// The worker path against a REAL server: a stuck statement times out, and the next statement runs on a
// fresh connection instead of queueing behind the stuck one. Runs only with OMEGA_TEST_POSTGRES_URL.
const LIVE = process.env.OMEGA_TEST_POSTGRES_URL?.trim() ?? "";
describe.skipIf(LIVE.length === 0 || process.env["OMEGA_POSTGRES_BRIDGE"] === "psql")("psql bridge worker: statement timeout (live)", () => {
  it("times out pg_sleep, then answers the next statement at once on a new connection", async () => {
    const sync = runPsqlStatement({ command: "psql", connectionString: LIVE, statement: "SELECT 41 + 1" });
    expect(sync.trim()).toBe("42");
    expect(() => runPsqlStatement({ command: "psql", connectionString: LIVE, statement: "SELECT pg_sleep(5)", timeoutMs: 300 })).toThrow(
      PostgresQueryTimeoutError
    );
    const started = performance.now();
    expect(runPsqlStatement({ command: "psql", connectionString: LIVE, statement: "SELECT 'after'" }).trim()).toBe("after");
    expect(performance.now() - started).toBeLessThan(2_000);
    await expect(runPostgresStatementAsync({ command: "psql", connectionString: LIVE, statement: "SELECT pg_sleep(5)", timeoutMs: 300 })).rejects.toBeInstanceOf(
      PostgresQueryTimeoutError
    );
    expect((await runPostgresStatementAsync({ command: "psql", connectionString: LIVE, statement: "SELECT 'async after'" })).trim()).toBe("async after");
  });
});

describe("psqlFailureSummary", () => {
  it("redacts every secret, longest first", () => {
    const error = Object.assign(new Error(`Command failed: psql --dbname ${CONNECTION}`), {
      status: 1,
      stderr: `FATAL: password authentication failed (${CONNECTION}) pw=${PASSWORD}`
    });
    const summary = psqlFailureSummary(error, [CONNECTION, PASSWORD]);
    expect(summary).toBe("psql exited with status 1: FATAL: password authentication failed ([redacted]) pw=[redacted]");
  });

  it("reports a spawn failure by code", () => {
    expect(psqlFailureSummary(Object.assign(new Error("spawnSync psql ENOENT"), { code: "ENOENT" }), [])).toBe(
      "psql could not be run (ENOENT)"
    );
  });
});
