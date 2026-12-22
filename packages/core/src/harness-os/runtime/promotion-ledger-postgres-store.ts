/**
 * PostgreSQL persistence backend for the promotion decision ledger.
 *
 * The ledger owns hash-chain sequencing and verification. This store persists already-sealed
 * `PromotionLedgerEntry` rows and reloads them in append order. Query columns are duplicated from
 * the JSONB payload so operators can inspect decisions without deserializing every row.
 */

import {
  OMEGA_PROMOTION_DECISION_PROTOCOL,
  isPromotionDecisionKind,
  type PromotionDecision
} from "../../harness-os-contracts.js";
import type { ChainedPromotionLedgerEntry, PromotionLedgerEntry, PromotionLedgerStore } from "./promotion-ledger.js";
import { runPsqlStatement } from "./psql-bridge.js";

export interface PromotionLedgerPostgresStoreOptions {
  /** PostgreSQL connection string for the default bridge: one warm connection held by a worker thread (`psql` per statement with `OMEGA_POSTGRES_BRIDGE=psql` or a custom `psqlCommand`). */
  readonly connectionString?: string;
  /** Optional sync query client for tests or embedders that provide their own bridge. */
  readonly client?: PromotionLedgerPostgresQueryClient;
  /** Schema for the ledger table. Defaults to `public`. */
  readonly schema?: string;
  /** Table name for the ledger table. Defaults to `omega_promotion_ledger_entries`. */
  readonly table?: string;
  /** `psql` binary path/name. Defaults to `psql`. */
  readonly psqlCommand?: string;
}

export interface PromotionLedgerPostgresQueryClient {
  query(sql: string, params?: readonly unknown[]): readonly Record<string, unknown>[];
  close?(): void;
}

export type PromotionLedgerPostgresStoreErrorCode = "invalid_argument" | "corrupt_ledger";

export class PromotionLedgerPostgresStoreError extends Error {
  readonly code: PromotionLedgerPostgresStoreErrorCode;
  readonly details: Readonly<Record<string, unknown>> | undefined;

  constructor(code: PromotionLedgerPostgresStoreErrorCode, message: string, details?: Readonly<Record<string, unknown>>) {
    super(message);
    this.name = "PromotionLedgerPostgresStoreError";
    this.code = code;
    this.details = details;
  }
}

/** Open a synchronous Postgres store for promotion ledger entries. */
export function createPromotionLedgerPostgresStore(options: PromotionLedgerPostgresStoreOptions): PromotionLedgerStore {
  return PromotionLedgerPostgresStore.open(options);
}

class PromotionLedgerPostgresStore implements PromotionLedgerStore {
  private readonly client: PromotionLedgerPostgresQueryClient;
  private readonly schemaRef: string;
  private readonly tableRef: string;

  private constructor(input: {
    readonly client: PromotionLedgerPostgresQueryClient;
    readonly schemaRef: string;
    readonly tableRef: string;
  }) {
    this.client = input.client;
    this.schemaRef = input.schemaRef;
    this.tableRef = input.tableRef;
  }

  static open(options: PromotionLedgerPostgresStoreOptions): PromotionLedgerPostgresStore {
    const schema = postgresIdent(options.schema ?? "public", "schema");
    const table = postgresIdent(options.table ?? "omega_promotion_ledger_entries", "table");
    const client = options.client ?? new PsqlPromotionLedgerClient({
      connectionString: requireNonEmptyText(options.connectionString ?? "", "connectionString"),
      command: options.psqlCommand ?? "psql"
    });
    const store = new PromotionLedgerPostgresStore({
      client,
      schemaRef: quotePostgresIdent(schema),
      tableRef: `${quotePostgresIdent(schema)}.${quotePostgresIdent(table)}`
    });
    store.setup();
    return store;
  }

  load(): readonly PromotionLedgerEntry[] {
    const rows = this.client.query(
      `SELECT payload_json::text AS payload_json FROM ${this.tableRef} ORDER BY row_seq ASC`
    );
    const entries: PromotionLedgerEntry[] = [];
    for (const [index, row] of rows.entries()) {
      const raw = String(row["payload_json"] ?? "");
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw this.corrupt(index, "payload is not valid JSON");
      }
      const entry = revivePromotionLedgerEntry(parsed);
      if (entry === undefined) {
        throw this.corrupt(index, "payload is not a well-formed PromotionLedgerEntry");
      }
      entries.push(entry);
    }
    return entries;
  }

  append(entry: ChainedPromotionLedgerEntry): void {
    this.client.query(
      `INSERT INTO ${this.tableRef} (
        chain_seq,
        entry_version,
        prev_hash,
        entry_hash,
        recorded_at,
        decision_id,
        decision_kind,
        subject_kind,
        subject_id,
        decided_at,
        decided_by,
        payload_json
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb)`,
      [
        entry.seq,
        entry.v,
        entry.prevHash,
        entry.hash,
        entry.recordedAt,
        entry.decision.id,
        entry.decision.decision,
        entry.decision.subject.kind,
        entry.decision.subject.id,
        entry.decision.decidedAt,
        nullableText(entry.decision.decidedBy),
        JSON.stringify(entry)
      ]
    );
  }

  close(): void {
    this.client.close?.();
  }

  private setup(): void {
    this.client.query(`
      CREATE SCHEMA IF NOT EXISTS ${this.schemaRef};
      CREATE TABLE IF NOT EXISTS ${this.tableRef} (
        row_seq BIGSERIAL PRIMARY KEY,
        chain_seq BIGINT,
        entry_version INTEGER,
        prev_hash TEXT,
        entry_hash TEXT,
        recorded_at TEXT NOT NULL,
        decision_id TEXT NOT NULL,
        decision_kind TEXT NOT NULL,
        subject_kind TEXT NOT NULL,
        subject_id TEXT NOT NULL,
        decided_at TEXT NOT NULL,
        decided_by TEXT,
        payload_json JSONB NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS omega_promotion_ledger_pg_chain_seq_uidx
        ON ${this.tableRef}(chain_seq)
        WHERE chain_seq IS NOT NULL;
      CREATE INDEX IF NOT EXISTS omega_promotion_ledger_pg_recorded_idx ON ${this.tableRef}(recorded_at);
      CREATE INDEX IF NOT EXISTS omega_promotion_ledger_pg_decision_idx ON ${this.tableRef}(decision_kind);
      CREATE INDEX IF NOT EXISTS omega_promotion_ledger_pg_subject_idx ON ${this.tableRef}(subject_kind, subject_id);
      CREATE INDEX IF NOT EXISTS omega_promotion_ledger_pg_decider_idx ON ${this.tableRef}(decided_by);
    `);
  }

  private corrupt(index: number, reason: string): PromotionLedgerPostgresStoreError {
    return new PromotionLedgerPostgresStoreError(
      "corrupt_ledger",
      `Promotion ledger Postgres store ${this.tableRef} has a corrupt row at index ${index}: ${reason}.`,
      { table: this.tableRef, rowIndex: index }
    );
  }
}

class PsqlPromotionLedgerClient implements PromotionLedgerPostgresQueryClient {
  private readonly connectionString: string;
  private readonly command: string;

  constructor(input: { readonly connectionString: string; readonly command: string }) {
    this.connectionString = input.connectionString;
    this.command = input.command;
  }

  query(sql: string, params: readonly unknown[] = []): readonly Record<string, unknown>[] {
    const rendered = renderPostgresSql(sql, params);
    try {
      const output = runPsqlStatement({ command: this.command, connectionString: this.connectionString, statement: rendered });
      if (/^\s*SELECT\s+/i.test(sql)) {
        return output
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line.length > 0)
          .map((line) => ({ payload_json: line }));
      }
      return [];
    } catch (error) {
      throw new PromotionLedgerPostgresStoreError(
        "invalid_argument",
        `Postgres promotion ledger query failed. Cause: ${errorSummary(error)}`
      );
    }
  }
}

function revivePromotionLedgerEntry(value: unknown): PromotionLedgerEntry | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (!isPromotionDecision(record.decision) || typeof record.recordedAt !== "string") {
    return undefined;
  }
  const hasAnyChainField = record.v !== undefined || record.seq !== undefined || record.prevHash !== undefined || record.hash !== undefined;
  if (!hasAnyChainField) {
    return record as unknown as PromotionLedgerEntry;
  }
  if (
    record.v === 2 &&
    typeof record.seq === "number" &&
    Number.isInteger(record.seq) &&
    record.seq >= 0 &&
    typeof record.prevHash === "string" &&
    typeof record.hash === "string"
  ) {
    return record as unknown as PromotionLedgerEntry;
  }
  return undefined;
}

function isPromotionDecision(value: unknown): value is PromotionDecision {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  const subject = record.subject;
  return (
    record.protocol === OMEGA_PROMOTION_DECISION_PROTOCOL &&
    typeof record.id === "string" &&
    isPromotionDecisionKind(record.decision) &&
    typeof record.decidedAt === "string" &&
    typeof record.reason === "string" &&
    Array.isArray(record.groundTruthReceipts) &&
    typeof subject === "object" &&
    subject !== null &&
    !Array.isArray(subject) &&
    typeof (subject as Record<string, unknown>).kind === "string" &&
    typeof (subject as Record<string, unknown>).id === "string"
  );
}

function requireNonEmptyText(value: string, field: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new PromotionLedgerPostgresStoreError("invalid_argument", `${field} must be a non-empty string.`);
  }
  return trimmed;
}

function postgresIdent(value: string, field: string): string {
  const trimmed = requireNonEmptyText(value, field);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmed)) {
    throw new PromotionLedgerPostgresStoreError("invalid_argument", `${field} must be a safe PostgreSQL identifier.`);
  }
  return trimmed;
}

function quotePostgresIdent(value: string): string {
  return `"${value.replace(/"/g, "\"\"")}"`;
}

function renderPostgresSql(sql: string, params: readonly unknown[]): string {
  return sql.replace(/\$(\d+)/g, (_match, indexText: string) => {
    const index = Number(indexText);
    if (!Number.isInteger(index) || index < 1 || index > params.length) {
      throw new PromotionLedgerPostgresStoreError("invalid_argument", `Missing PostgreSQL parameter $${indexText}.`);
    }
    return postgresLiteral(params[index - 1]);
  });
}

function postgresLiteral(value: unknown): string {
  if (value === null || value === undefined) {
    return "NULL";
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new PromotionLedgerPostgresStoreError("invalid_argument", "PostgreSQL numeric parameter must be finite.");
    }
    return String(value);
  }
  if (typeof value === "boolean") {
    return value ? "TRUE" : "FALSE";
  }
  return `'${String(value).replace(/'/g, "''")}'`;
}

function nullableText(value: string | undefined): string | null {
  return value ?? null;
}

function errorSummary(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
