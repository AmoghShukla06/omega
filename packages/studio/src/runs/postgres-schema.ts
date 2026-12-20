// The Postgres run store's schema (A7 slice a1): numbered, forward-only migrations, applied once per schema under a
// session advisory lock, so replicas opening one database at the same time apply each exactly once. The tables mirror
// the SQLite store's (store/dev-store.ts, store/revision-ownership.ts) column for column, so a row reads back the same
// (runs/run-index.ts entryFromRow). Times and JSON stay text, byte for byte what the SQLite store writes; lease expiry
// is the database clock in milliseconds, as SQLite's is.

import { ASKED_RUN_SCHEMA } from "./asked-run-store.js";
import { CHAT_STARTS_MIGRATION } from "./postgres-chat-starts-schema.js";
import { CRONS_MIGRATION } from "./postgres-crons-schema.js";
import { FORK_COPY_MIGRATION } from "./postgres-fork-copy-schema.js";
import { INTERRUPTS_MIGRATION } from "./postgres-interrupts-schema.js";
import { RECEIPT_OUTBOX_MIGRATION } from "./postgres-receipt-outbox-schema.js";
import { RECORDS_MIGRATION } from "./postgres-records-schema.js";
import { RUN_EVALUATIONS_MIGRATION } from "./postgres-run-evaluations-schema.js";
import { RUN_PROJECTS_MIGRATION } from "./postgres-run-projects.js";
import { RUN_POLICIES_MIGRATION } from "./postgres-run-policies-schema.js";
import { DEPLOYMENT_CONTROL_WRITES_MIGRATION, REVISION_LEDGER_MIGRATION } from "./postgres-revision-schema.js";
import { SECRET_MASKS_MIGRATION } from "./postgres-secret-masks.js";
import { WRITE_KEY_FENCE_MIGRATION } from "./postgres-write-key-fence-schema.js";
import { WRITE_OUTCOME_MIGRATION } from "./postgres-write-outcome-schema.js";
import { DATASETS_MIGRATION } from "./postgres-datasets-schema.js";
import { checkOut, postgresSchemaName, storeError, type PostgresPool } from "./postgres-connection.js";

/** Migration n is MIGRATIONS[n - 1]. Never edit a released one; add the next. */
const MIGRATIONS: readonly string[] = [
  `CREATE TABLE studio_runs (
     id text PRIMARY KEY,
     workflow_id text NOT NULL,
     status text NOT NULL,
     owner_pid integer,
     owner_server text,
     owner_attempt text,
     attempt integer NOT NULL,
     execution_id text,
     trace_id text NOT NULL,
     created_at text NOT NULL,
     started_at text NOT NULL,
     updated_at text NOT NULL,
     interrupted_at text,
     last_checkpoint_id text,
     core_claim_id text,
     workflow_json text NOT NULL,
     input_json text NOT NULL,
     breakpoints_json text,
     steps_json text NOT NULL,
     checkpoints_json text NOT NULL,
     owner_runtime text,
     owner_incarnation text,
     published_metadata_json text
   );
   CREATE INDEX studio_runs_by_status ON studio_runs (status);
   CREATE TABLE studio_run_events (
     run_id text NOT NULL,
     seq integer NOT NULL,
     kind text NOT NULL,
     event_json text NOT NULL,
     PRIMARY KEY (run_id, seq)
   );
   CREATE TABLE studio_runtime_leases (
     identity text PRIMARY KEY,
     deployment_id text NOT NULL,
     sequence integer NOT NULL,
     expires_at bigint NOT NULL,
     phase text NOT NULL
   );`,
  // Slice b: threads and run links, idempotency and write keys, run notices.
  RECORDS_MIGRATION,
  // The start metadata a run's history reads (runs/run-index.ts start_metadata_json), as the SQLite store keeps it.
  "ALTER TABLE studio_runs ADD COLUMN start_metadata_json text",
  // The webhook a run's request named (runs/durability.ts studio_run_webhooks), which a run notice copies when an attempt ends.
  `CREATE TABLE studio_run_webhooks (
     run_id text COLLATE "C" PRIMARY KEY,
     webhook text,
     context_json text,
     created_at text COLLATE "C" NOT NULL
   )`,
  // The tracing project each run was recorded into (postgres-run-projects.ts), beside the runs a project's counts join.
  RUN_PROJECTS_MIGRATION,
  REVISION_LEDGER_MIGRATION,
  // The chat start reservation a chat send, edit or retry takes on its thread (runs/postgres-run-chat-starts.ts).
  CHAT_STARTS_MIGRATION,
  // Each run's recorded graph and lineage, where a fork and a thread copy write them with the run's link.
  FORK_COPY_MIGRATION,
  // Interrupts: the pauses that wait on a person, and their event stream, shared by every replica.
  INTERRUPTS_MIGRATION,
  // Crons: their schedules, firing ledger and process heartbeats, shared by every server on the database.
  CRONS_MIGRATION,
  // Each run's policy: the options it was started with, written in the transaction that starts the run and read by every replica.
  RUN_POLICIES_MIGRATION,
  // The mask set a deployment's servers share, encrypted (runs/postgres-secret-masks.ts), each run's mask scope, and the trigger
  // functions' search_path pinned to this schema.
  SECRET_MASKS_MIGRATION,
  // The audit receipts a keyed write staged in its transaction, appended to the audit trail after its commit (receipts/write-receipts.ts).
  RECEIPT_OUTBOX_MIGRATION,
  // The evaluations of runs (run-evaluations.ts), stored with the runs they score so every server lists them.
  RUN_EVALUATIONS_MIGRATION,
  // The write keys' fence and the receipt outbox's database-clock staging time (postgres-run-keys.ts).
  WRITE_KEY_FENCE_MIGRATION,
  // The kept outcome of a keyed thread seed between its native write and its answer's commit (postgres-run-keys.ts keepOutcome).
  WRITE_OUTCOME_MIGRATION,
  // Exact write evidence for stop receipts, retained across later control writes.
  DEPLOYMENT_CONTROL_WRITES_MIGRATION,
  // The asked (child) runs an ask_agent call started and their retained evidence events (runs/asked-run-store.ts).
  ASKED_RUN_SCHEMA,
  // Datasets and immutable dataset versions shared by every server on this run store.
  DATASETS_MIGRATION
];

/** The schema version this code writes. */
export const POSTGRES_RUN_STORE_SCHEMA_VERSION = MIGRATIONS.length;

/** Migration n is POSTGRES_RUN_STORE_MIGRATIONS[n - 1] (read only: the numbering test pins each released one's place). */
export const POSTGRES_RUN_STORE_MIGRATIONS: readonly string[] = Object.freeze([...MIGRATIONS]);

/**
 * Creates `schema` if needed and applies every migration it lacks, in one transaction, holding a session advisory lock
 * keyed on the schema so concurrent openers wait for each other. A schema newer than this code is refused.
 */
export async function migratePostgresRunStore(pool: PostgresPool, schema: string): Promise<void> {
  const name = postgresSchemaName(schema);
  const { client, release } = await checkOut(pool, "connect to its database");
  let broken = false;
  try {
    await client.query("SELECT pg_advisory_lock(hashtext($1))", [`omega-studio-run-store:${name}`]);
    try {
      await client.query("BEGIN");
      await client.query(`CREATE SCHEMA IF NOT EXISTS "${name}"`);
      await client.query(`CREATE TABLE IF NOT EXISTS "${name}".studio_schema_migrations (
        version integer PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT clock_timestamp())`);
      const current = Number((await client.query(`SELECT COALESCE(MAX(version), 0) AS version FROM "${name}".studio_schema_migrations`)).rows[0]?.version ?? 0);
      if (current > MIGRATIONS.length) throw new Error(`The Postgres run store schema is at version ${String(current)}, newer than this release supports (${String(MIGRATIONS.length)}).`);
      await client.query(`SET LOCAL search_path TO "${name}"`);
      for (let version = current + 1; version <= MIGRATIONS.length; version += 1) {
        await client.query(MIGRATIONS[version - 1]!);
        await client.query("INSERT INTO studio_schema_migrations (version) VALUES ($1)", [version]);
      }
      await client.query("COMMIT");
    } catch (failure) {
      await client.query("ROLLBACK").catch(() => { broken = true; });
      throw failure;
    } finally {
      await client.query("SELECT pg_advisory_unlock(hashtext($1))", [`omega-studio-run-store:${name}`]).catch(() => { broken = true; });
    }
  } catch (error) {
    storeError("prepare its schema", error);
  } finally {
    release(broken);
  }
}
