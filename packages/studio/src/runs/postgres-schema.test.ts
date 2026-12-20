// The Postgres run store's migration numbering, without a database: migration n is the array's n-th entry, so a compose that
// reorders or repeats one would rewrite a released number. Run-projects shipped migration 5; the managed-revision line follows it.
import { describe, expect, it } from "vitest";
import { ASKED_RUN_SCHEMA } from "./asked-run-store.js";
import { CHAT_STARTS_MIGRATION } from "./postgres-chat-starts-schema.js";
import { CRONS_MIGRATION } from "./postgres-crons-schema.js";
import { FORK_COPY_MIGRATION } from "./postgres-fork-copy-schema.js";
import { INTERRUPTS_MIGRATION } from "./postgres-interrupts-schema.js";
import { RECEIPT_OUTBOX_MIGRATION } from "./postgres-receipt-outbox-schema.js";
import { RECORDS_MIGRATION } from "./postgres-records-schema.js";
import { DEPLOYMENT_CONTROL_WRITES_MIGRATION, REVISION_LEDGER_MIGRATION } from "./postgres-revision-schema.js";
import { RUN_EVALUATIONS_MIGRATION } from "./postgres-run-evaluations-schema.js";
import { RUN_POLICIES_MIGRATION } from "./postgres-run-policies-schema.js";
import { RUN_PROJECTS_MIGRATION } from "./postgres-run-projects.js";
import { POSTGRES_RUN_STORE_MIGRATIONS, POSTGRES_RUN_STORE_SCHEMA_VERSION } from "./postgres-schema.js";
import { SECRET_MASKS_MIGRATION } from "./postgres-secret-masks.js";
import { WRITE_KEY_FENCE_MIGRATION } from "./postgres-write-key-fence-schema.js";
import { WRITE_OUTCOME_MIGRATION } from "./postgres-write-outcome-schema.js";
import { DATASETS_MIGRATION } from "./postgres-datasets-schema.js";

// Use a short identifier in failure output. Inline migrations without exported constants are identified by their SQL.
const pinned = [
  ["studio_runs", /^CREATE TABLE studio_runs \(/],
  ["RECORDS_MIGRATION", RECORDS_MIGRATION],
  ["start_metadata_json", "ALTER TABLE studio_runs ADD COLUMN start_metadata_json text"],
  ["studio_run_webhooks", /^CREATE TABLE studio_run_webhooks \(/],
  ["RUN_PROJECTS_MIGRATION", RUN_PROJECTS_MIGRATION],
  ["REVISION_LEDGER_MIGRATION", REVISION_LEDGER_MIGRATION],
  ["CHAT_STARTS_MIGRATION", CHAT_STARTS_MIGRATION],
  ["FORK_COPY_MIGRATION", FORK_COPY_MIGRATION],
  ["INTERRUPTS_MIGRATION", INTERRUPTS_MIGRATION],
  ["CRONS_MIGRATION", CRONS_MIGRATION],
  ["RUN_POLICIES_MIGRATION", RUN_POLICIES_MIGRATION],
  ["SECRET_MASKS_MIGRATION", SECRET_MASKS_MIGRATION],
  ["RECEIPT_OUTBOX_MIGRATION", RECEIPT_OUTBOX_MIGRATION],
  ["RUN_EVALUATIONS_MIGRATION", RUN_EVALUATIONS_MIGRATION],
  ["WRITE_KEY_FENCE_MIGRATION", WRITE_KEY_FENCE_MIGRATION],
  ["WRITE_OUTCOME_MIGRATION", WRITE_OUTCOME_MIGRATION],
  ["DEPLOYMENT_CONTROL_WRITES_MIGRATION", DEPLOYMENT_CONTROL_WRITES_MIGRATION],
  ["ASKED_RUN_SCHEMA", ASKED_RUN_SCHEMA],
  ["DATASETS_MIGRATION", DATASETS_MIGRATION]
] as const;

function migrationId(sql: string): string {
  return pinned.find(([, match]) => typeof match === "string" ? match === sql : match.test(sql))?.[0] ?? "unrecognized migration";
}

describe("the Postgres run store's migration numbering", () => {
  it("STUDIO-POSTGRES-SCHEMA-PIN: pins the exact migration count and ordered migration ids", () => {
    const migrations = POSTGRES_RUN_STORE_MIGRATIONS;
    expect(migrations).toHaveLength(19);
    expect(POSTGRES_RUN_STORE_SCHEMA_VERSION).toBe(19);
    expect(new Set(migrations).size).toBe(19);
    // The first, third and fourth migrations are inline in the runner; identify those by their opening SQL.
    expect(migrations.map((sql, index) => ({ id: index + 1, sql }))).toEqual([
      { id: 1, sql: expect.stringMatching(/^CREATE TABLE studio_runs \(/) },
      { id: 2, sql: RECORDS_MIGRATION },
      { id: 3, sql: "ALTER TABLE studio_runs ADD COLUMN start_metadata_json text" },
      { id: 4, sql: expect.stringMatching(/^CREATE TABLE studio_run_webhooks \(/) },
      { id: 5, sql: RUN_PROJECTS_MIGRATION },
      { id: 6, sql: REVISION_LEDGER_MIGRATION },
      { id: 7, sql: CHAT_STARTS_MIGRATION },
      { id: 8, sql: FORK_COPY_MIGRATION },
      { id: 9, sql: INTERRUPTS_MIGRATION },
      { id: 10, sql: CRONS_MIGRATION },
      { id: 11, sql: RUN_POLICIES_MIGRATION },
      { id: 12, sql: SECRET_MASKS_MIGRATION },
      { id: 13, sql: RECEIPT_OUTBOX_MIGRATION },
      { id: 14, sql: RUN_EVALUATIONS_MIGRATION },
      { id: 15, sql: WRITE_KEY_FENCE_MIGRATION },
      { id: 16, sql: WRITE_OUTCOME_MIGRATION },
      { id: 17, sql: DEPLOYMENT_CONTROL_WRITES_MIGRATION },
      { id: 18, sql: ASKED_RUN_SCHEMA },
      { id: 19, sql: DATASETS_MIGRATION }
    ]);
  });

  it("run-projects keeps migration 5, and the managed-revision line's migrations follow it in order from 6", () => {
    const version = (migration: string) => POSTGRES_RUN_STORE_MIGRATIONS.indexOf(migration) + 1;
    expect(version(RUN_PROJECTS_MIGRATION)).toBe(5);
    expect([REVISION_LEDGER_MIGRATION, CHAT_STARTS_MIGRATION, FORK_COPY_MIGRATION, INTERRUPTS_MIGRATION, CRONS_MIGRATION,
      RUN_POLICIES_MIGRATION, SECRET_MASKS_MIGRATION, RECEIPT_OUTBOX_MIGRATION, RUN_EVALUATIONS_MIGRATION, WRITE_KEY_FENCE_MIGRATION,
      WRITE_OUTCOME_MIGRATION, DEPLOYMENT_CONTROL_WRITES_MIGRATION].map(version)).toEqual([6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17]);
  });

  it("pins every released migration in order, with DATASETS_MIGRATION at slot 19", () => {
    expect(POSTGRES_RUN_STORE_MIGRATIONS.map(migrationId)).toEqual(pinned.map(([id]) => id));
    expect(POSTGRES_RUN_STORE_MIGRATIONS[17]).toBe(ASKED_RUN_SCHEMA);
    expect(POSTGRES_RUN_STORE_MIGRATIONS[18]).toBe(DATASETS_MIGRATION);
  });
});
