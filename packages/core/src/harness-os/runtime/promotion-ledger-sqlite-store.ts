/**
 * SQLite persistence backend for the promotion decision ledger.
 *
 * The ledger owns hash-chain sequencing and verification. This store persists already-sealed
 * `PromotionLedgerEntry` rows and reloads them in append order. Query columns are duplicated from
 * the JSON payload so operators can inspect decisions without deserializing every row.
 */

import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

import {
  OMEGA_PROMOTION_DECISION_PROTOCOL,
  isPromotionDecisionKind,
  type PromotionDecision
} from "../../harness-os-contracts.js";
import type { ChainedPromotionLedgerEntry, PromotionLedgerEntry, PromotionLedgerStore } from "./promotion-ledger.js";

export interface PromotionLedgerSqliteStoreOptions {
  readonly databasePath: string;
  readonly timeoutMs?: number;
}

export type PromotionLedgerSqliteStoreErrorCode = "invalid_argument" | "sqlite_unavailable" | "corrupt_ledger";

export class PromotionLedgerSqliteStoreError extends Error {
  readonly code: PromotionLedgerSqliteStoreErrorCode;
  readonly details: Readonly<Record<string, unknown>> | undefined;

  constructor(code: PromotionLedgerSqliteStoreErrorCode, message: string, details?: Readonly<Record<string, unknown>>) {
    super(message);
    this.name = "PromotionLedgerSqliteStoreError";
    this.code = code;
    this.details = details;
  }
}

/** Open a synchronous SQLite store for promotion ledger entries. */
export function createPromotionLedgerSqliteStore(options: PromotionLedgerSqliteStoreOptions): PromotionLedgerStore {
  return PromotionLedgerSqliteStore.open(options);
}

interface PromotionLedgerSqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): PromotionLedgerSqliteStatement;
  close(): void;
}

interface PromotionLedgerSqliteStatement {
  run(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

interface PromotionLedgerSqliteModule {
  readonly DatabaseSync: new (databasePath: string, options?: { timeout?: number; defensive?: boolean }) => PromotionLedgerSqliteDatabase;
}

class PromotionLedgerSqliteStore implements PromotionLedgerStore {
  private closed = false;

  private constructor(
    private readonly db: PromotionLedgerSqliteDatabase,
    private readonly databasePath: string
  ) {}

  static open(options: PromotionLedgerSqliteStoreOptions): PromotionLedgerSqliteStore {
    const databasePath = requireNonEmptyText(options.databasePath, "databasePath");
    if (databasePath !== ":memory:") {
      mkdirSync(path.dirname(databasePath), { recursive: true });
    }
    const sqlite = importPromotionLedgerNodeSqlite();
    const db = new sqlite.DatabaseSync(databasePath, {
      timeout: options.timeoutMs ?? 5_000,
      defensive: true
    });
    db.exec("PRAGMA foreign_keys = ON;");
    if (databasePath !== ":memory:") {
      switchToWal(db, "promotion-ledger", options.timeoutMs ?? 5_000);
    }
    setupPromotionLedgerSchema(db);
    return new PromotionLedgerSqliteStore(db, databasePath);
  }

  load(): readonly PromotionLedgerEntry[] {
    const rows = this.db
      .prepare("SELECT row_seq, payload_json FROM omega_promotion_ledger_entries ORDER BY row_seq ASC")
      .all() as readonly { readonly row_seq?: unknown; readonly payload_json?: unknown }[];
    const entries: PromotionLedgerEntry[] = [];
    for (const [index, row] of rows.entries()) {
      const raw = String(row.payload_json ?? "");
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw this.corrupt(index, row.row_seq, "payload is not valid JSON");
      }
      const entry = revivePromotionLedgerEntry(parsed);
      if (entry === undefined) {
        throw this.corrupt(index, row.row_seq, "payload is not a well-formed PromotionLedgerEntry");
      }
      entries.push(entry);
    }
    return entries;
  }

  append(entry: ChainedPromotionLedgerEntry): void {
    this.db.prepare(`
      INSERT INTO omega_promotion_ledger_entries (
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
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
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
      sqliteNullableText(entry.decision.decidedBy),
      JSON.stringify(entry)
    );
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.db.close();
  }

  private corrupt(index: number, rowSeq: unknown, reason: string): PromotionLedgerSqliteStoreError {
    return new PromotionLedgerSqliteStoreError(
      "corrupt_ledger",
      `Promotion ledger SQLite store ${this.databasePath} has a corrupt row at index ${index}: ${reason}.`,
      { databasePath: this.databasePath, rowIndex: index, rowSeq: String(rowSeq ?? index) }
    );
  }
}

function setupPromotionLedgerSchema(db: PromotionLedgerSqliteDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS omega_promotion_ledger_entries (
      row_seq INTEGER PRIMARY KEY,
      chain_seq INTEGER,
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
      payload_json TEXT NOT NULL
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS omega_promotion_ledger_chain_seq_uidx
      ON omega_promotion_ledger_entries(chain_seq)
      WHERE chain_seq IS NOT NULL;
    CREATE INDEX IF NOT EXISTS omega_promotion_ledger_recorded_idx ON omega_promotion_ledger_entries(recorded_at);
    CREATE INDEX IF NOT EXISTS omega_promotion_ledger_decision_idx ON omega_promotion_ledger_entries(decision_kind);
    CREATE INDEX IF NOT EXISTS omega_promotion_ledger_subject_idx ON omega_promotion_ledger_entries(subject_kind, subject_id);
    CREATE INDEX IF NOT EXISTS omega_promotion_ledger_decider_idx ON omega_promotion_ledger_entries(decided_by);
  `);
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

function importPromotionLedgerNodeSqlite(): PromotionLedgerSqliteModule {
  const require = createRequire(import.meta.url);
  try {
    return require("node:sqlite") as PromotionLedgerSqliteModule;
  } catch (error) {
    throw new PromotionLedgerSqliteStoreError(
      "sqlite_unavailable",
      `SQLite promotion ledgers require Node's node:sqlite module. Cause: ${errorSummary(error)}`
    );
  }
}

function requireNonEmptyText(value: string, field: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new PromotionLedgerSqliteStoreError("invalid_argument", `${field} must be a non-empty string.`);
  }
  return trimmed;
}

function sqliteNullableText(value: string | undefined): string | null {
  return value ?? null;
}

function errorSummary(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Imported last (imports are hoisted): docs and pins name lines of this file by number.
import { switchToWal } from "../../sqlite-wal.js";
