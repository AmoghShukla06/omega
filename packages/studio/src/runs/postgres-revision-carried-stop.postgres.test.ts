// on the Postgres run store: a candidate that carries a deployment stop (`carriedStop: true`) takes over admission while the
// control row stays stopped/emergency; the barrier, ticket and ownership refusals are unchanged. Mirrors the SQLite cases in
// store/revision-admission-carried-stop.test.ts. Runs only when OMEGA_TEST_POSTGRES_URL names a database; otherwise reported skipped.
import { afterEach, describe, expect, it, vi } from "vitest";
import { openPostgresPool, type PostgresPool } from "./postgres-connection.js";
import { assertDeploymentRunning } from "./postgres-revision-control.js";
import { PostgresRevisionOwnership } from "./postgres-revision-ownership.js";
import { dropPostgresStudioRunStoreSchema } from "./postgres-run-store.js";
import { migratePostgresRunStore } from "./postgres-schema.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
let cases = 0;
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const runtime = (revision: number, suffix = "") => ({ deploymentId: "dep-1", revision, runtimeId: `runtime-${revision}${suffix}`, incarnation: `boot-${revision}${suffix}` });
const key = (revision: number) => JSON.stringify(runtime(revision));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const carried = { carriedStop: true } as any;

async function admitted() {
  const schema = `omega_carried_stop_${process.pid}_${String(cases += 1)}`;
  const pools: PostgresPool[] = [];
  cleanups.push(async () => {
    for (const opened of pools) await opened.end().catch(() => undefined);
    await dropPostgresStudioRunStoreSchema(url!, schema);
  });
  const open = async () => {
    const pool = await openPostgresPool(url!, schema, 4);
    await migratePostgresRunStore(pool, schema);
    pools.push(pool);
    return { pool, ownership: new PostgresRevisionOwnership(pool) };
  };
  const first = await open(), second = await open();
  await first.ownership.register(runtime(1), 60_000);
  await first.ownership.activate(runtime(1), 0, 1);
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  return { first, second };
}
type Store = Awaited<ReturnType<typeof admitted>>["first"];
const admission = async (store: Store) => (await store.pool.query("SELECT generation, identity FROM studio_admission WHERE deployment_id = 'dep-1'")).rows[0];
const control = (store: Store, mode: "stopped" | "emergency" | "running", version: number, actor = "omega deploy") =>
  store.pool.query(`INSERT INTO studio_deployment_control VALUES ('dep-1', $1, $2, $3, NULL, 0)
  ON CONFLICT (deployment_id) DO UPDATE SET version = excluded.version, mode = excluded.mode`, [version, mode, actor]);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const candidate = (store: Store, election?: any, sequence = 1): Promise<number> => store.ownership.activate(runtime(2), 1, sequence, 60_000, election);

describe.skipIf(url === undefined || url === "")("carried stop on the Postgres run store (OMEGA_TEST_POSTGRES_URL)", () => {
  for (const [label, mode, actor] of [["record stop", "stopped", "omega deploy"], ["Studio stop", "stopped", "studio:operator"], ["token stop", "stopped", "token:synthetic-label"], ["emergency stop", "emergency", "studio:operator"]] as const) {
    it(`OME57-STUDIO-PG-${label.replace(/\s/g, "-")}: the carrying candidate takes over; runs stay refused until running (postgres)`, async () => {
      const { first, second } = await admitted();
      await control(first, mode, 1, actor);
      expect(await candidate(second, carried)).toBe(2);
      expect(await admission(second)).toEqual({ generation: 2, identity: key(2) });
      expect((await second.pool.query("SELECT phase FROM studio_runtime_leases WHERE identity = $1", [key(1)])).rows[0]).toEqual({ phase: "draining" });
      expect((await second.pool.query("SELECT mode, version FROM studio_deployment_control WHERE deployment_id = 'dep-1'")).rows[0]).toMatchObject({ mode });
      await expect(assertDeploymentRunning(second.pool, "dep-1")).rejects.toMatchObject({ code: "deployment_stopped" });
      await control(first, "running", 2);
      await expect(assertDeploymentRunning(second.pool, "dep-1")).resolves.toBeUndefined();
    });
  }

  it("OME57-STUDIO-PG-lost-expired: predecessor lease expired and stopped: the carrying candidate takes over (postgres)", async () => {
    const { first, second } = await admitted();
    await control(first, "stopped", 1);
    await first.pool.query("UPDATE studio_runtime_leases SET expires_at = 1 WHERE identity = $1", [key(1)]);
    expect(await candidate(second, carried)).toBe(2);
  });

  it("OME57-STUDIO-PG-G1: GUARD no carriedStop is still refused stopped (postgres)", async () => {
    const { first, second } = await admitted();
    await control(first, "stopped", 1);
    await expect(candidate(second)).rejects.toThrow("Revision admission refused: stopped");
    await control(first, "emergency", 2);
    await expect(candidate(second, {})).rejects.toThrow("Revision admission refused: stopped");
    expect(await admission(second)).toEqual({ generation: 1, identity: key(1) });
  });

  it("OME57-STUDIO-PG-G2: GUARD carriedStop with a foreign held barrier is refused generation (postgres)", async () => {
    const { first, second } = await admitted();
    await control(first, "stopped", 1);
    await first.pool.query("INSERT INTO studio_revision_barrier VALUES ('dep-1', 'other-switch', 7, $1, 'holding', 0)", [key(1)]);
    await expect(candidate(second, carried)).rejects.toThrow("Revision admission refused: generation");
  });

  it("OME57-STUDIO-PG-G3: GUARD carriedStop with a pending ticket is refused tickets (postgres)", async () => {
    const { first, second } = await admitted();
    await control(first, "stopped", 1);
    await first.pool.query("INSERT INTO studio_admission_tickets VALUES ('dep-1', 'req-1', 1, $1, 'pending', 0, 30000, NULL)", [key(1)]);
    await expect(candidate(second, carried)).rejects.toThrow("Revision admission refused: tickets");
  });

  it("OME57-STUDIO-PG-G4: GUARD carriedStop with a wrong sequence or expectedOwner is refused ownership lost (postgres)", async () => {
    const { first, second } = await admitted();
    await control(first, "stopped", 1);
    await expect(candidate(second, carried, 9)).rejects.toThrow("Revision ownership lost");
    await expect(candidate(second, { ...carried, expectedOwner: runtime(1, "-other") })).rejects.toThrow("Revision ownership lost");
    expect(await admission(second)).toEqual({ generation: 1, identity: key(1) });
  });
});
