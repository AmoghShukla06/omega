import type { StudioRunOwner } from "../runs/run-index.js";
import { changes, sqliteTransaction, type SqliteConnection } from "./sqlite.js";
import { assertAdmissionPreconditions } from "./revision-eligibility.js";
import { revisionOverlapEnabled } from "./revision-work.js";

export interface RuntimeIdentity {
  readonly deploymentId: string;
  readonly revision: number;
  readonly runtimeId: string;
  readonly incarnation: string;
}

/** @internal Managed-revision evidence shape shared with @omega/agent-server; not a public API. */
export function runtimeKey(identity: RuntimeIdentity | undefined): string | null {
  if (identity === undefined) return null;
  const { deploymentId, revision, runtimeId, incarnation } = identity;
  if (![deploymentId, runtimeId, incarnation].every((value) => typeof value === "string" && value.length > 0 && value.length <= 256)) throw new Error("Invalid runtime identity");
  integer(revision, 1);
  // Persisted key: same bytes as JSON.stringify of the object, built from primitives only.
  return `{"deploymentId":${JSON.stringify(deploymentId)},"revision":${String(revision)},"runtimeId":${JSON.stringify(runtimeId)},"incarnation":${JSON.stringify(incarnation)}}`;
}
const NOW = "CAST(unixepoch('subsec') * 1000 AS INTEGER)";
function integer(value: number, minimum = 0, maximum = Number.MAX_SAFE_INTEGER - 1): void {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) throw new Error("Invalid ownership integer");
}
export const OWNERSHIP_VERSION = "2";
export function setupRevisionOwnership(db: SqliteConnection): void {
  db.exec(`CREATE TABLE IF NOT EXISTS studio_runtime_leases (
    identity TEXT PRIMARY KEY, deployment_id TEXT NOT NULL, sequence INTEGER NOT NULL, expires_at INTEGER NOT NULL, phase TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS studio_admission (deployment_id TEXT PRIMARY KEY, generation INTEGER NOT NULL, identity TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS studio_admission_ledger (deployment_id TEXT NOT NULL, generation INTEGER NOT NULL, operation_id TEXT,
      identity TEXT NOT NULL, expected_identity TEXT, ticket TEXT, binding TEXT, PRIMARY KEY (deployment_id, generation), UNIQUE (deployment_id, operation_id));
    CREATE TRIGGER IF NOT EXISTS studio_admission_ledger_update BEFORE UPDATE ON studio_admission_ledger BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
    CREATE TRIGGER IF NOT EXISTS studio_admission_ledger_delete BEFORE DELETE ON studio_admission_ledger BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
    CREATE TRIGGER IF NOT EXISTS studio_admission_ledger_insert BEFORE INSERT ON studio_admission_ledger WHEN EXISTS (SELECT 1 FROM studio_admission_ledger
      WHERE deployment_id = NEW.deployment_id AND (generation = NEW.generation OR operation_id = NEW.operation_id)) BEGIN SELECT RAISE(ABORT, 'append-only ledger'); END;
    CREATE TABLE IF NOT EXISTS studio_admission_floor (deployment_id TEXT PRIMARY KEY, anchor TEXT NOT NULL, floor INTEGER NOT NULL, ticket TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS studio_admission_base (deployment_id TEXT PRIMARY KEY, generation INTEGER NOT NULL, identity TEXT NOT NULL);`);
  // Old (pre-ledger) writers fail at the store: every admission write needs its ledger row first, in the same transaction.
  for (const [name, event] of [["studio_admission_insert", "INSERT"], ["studio_admission_update", "UPDATE"]]) {
    db.exec(`CREATE TRIGGER IF NOT EXISTS ${name} BEFORE ${event} ON studio_admission WHEN NOT EXISTS (SELECT 1 FROM studio_admission_ledger
      WHERE deployment_id = NEW.deployment_id AND generation = NEW.generation AND identity = NEW.identity) BEGIN SELECT RAISE(ABORT, 'unledgered revision admission'); END;`);
  }
  if (!db.prepare("PRAGMA table_info(studio_runs)").all().some((column) => column.name === "owner_runtime")) db.exec("ALTER TABLE studio_runs ADD COLUMN owner_runtime TEXT");
  const version = ownershipVersion(db);
  if (version === undefined) {
    // Pre-ledger admission is an observed owner/G only: a base for later exact CAS, never a receipt.
    db.exec("INSERT INTO studio_admission_base SELECT deployment_id, generation, identity FROM studio_admission");
    db.exec("CREATE TABLE studio_revision_ownership (version TEXT NOT NULL)");
    db.prepare("INSERT INTO studio_revision_ownership VALUES (?)").run(OWNERSHIP_VERSION);
  } else if (version !== OWNERSHIP_VERSION) throw new Error(`Revision ownership schema ${String(version)} is not supported`);
}
/** The ownership ledger version, kept in its own table (studio_meta is unchanged); undefined before the ledger. */
function ownershipVersion(db: Pick<SqliteConnection, "prepare">): unknown {
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'studio_revision_ownership'").get() === undefined) return undefined;
  const rows = db.prepare("SELECT version FROM studio_revision_ownership").all();
  if (rows.length !== 1) throw new Error("Invalid revision ownership version");
  return ownField(rows[0], "version");
}

/**
 * Immutable epoch anchor A of one physical allocation; the CAS-replaceable attempt ticket is stored beside it.
 * @internal Managed-revision evidence shape shared with @omega/agent-server; not a public API.
 */
export interface FloorAnchor {
  readonly deploymentId: string; readonly root: string; readonly allocation: string; readonly incarnation: string;
  readonly epoch: number; readonly floor: number;
}
export function floorAnchorKey(given: FloorAnchor): string {
  const [deploymentId, root, allocation, incarnation] = ["deploymentId", "root", "allocation", "incarnation"].map((key) => text(ownField(given, key)));
  const epoch = ownField(given, "epoch"), floor = ownField(given, "floor");
  if (typeof epoch !== "number" || typeof floor !== "number") throw new Error("Invalid floor anchor");
  integer(epoch, 1);
  integer(floor);
  // Persisted key built from validated primitives only, like runtimeKey.
  return `{"deploymentId":${JSON.stringify(deploymentId)},"root":${JSON.stringify(root)},"allocation":${JSON.stringify(allocation)},"incarnation":${JSON.stringify(incarnation)},"epoch":${String(epoch)},"floor":${String(floor)}}`;
}
/**
 * Exact election request facts persisted with the admission CAS. Absent fields keep the legacy generation-only CAS.
 * @internal Managed-revision evidence shape shared with @omega/agent-server; not a public API.
 */
export interface ElectionRequest {
  readonly operationId?: string;
  /** The owner the request expects at its generation; null expects absent admission. */
  readonly expectedOwner?: RuntimeIdentity | null;
  readonly anchor?: FloorAnchor;
  readonly ticket?: string;
  readonly binding?: string;
  /**
   * the candidate booted stopped (it carries the deployment's stop), so a stopped deployment's cutover may admit it: it takes
   * over stopped, and new runs stay refused until a start. Lifts only the stop refusal; every other admission precondition holds.
   */
  readonly carriedStop?: true;
}
/** One append-only admission ledger row. @internal Managed-revision evidence shape shared with @omega/agent-server; not a public API. */
export interface LedgerEntry {
  readonly generation: number; readonly operationId: string | null; readonly owner: string; readonly expectedOwner: string | null;
  readonly ticket: string | null; readonly binding: string | null;
}
/**
 * One coherent read of the managed namespace; caller holds the read transaction. Inconsistent history throws.
 * @internal Managed-revision evidence shape shared with @omega/agent-server; not a public API.
 */
export interface RevisionEvidence {
  readonly ownership: "ledger" | "legacy" | "none";
  readonly admission: { readonly generation: number; readonly owner: string } | null;
  readonly observed: { readonly generation: number; readonly owner: string } | null;
  readonly floor: { readonly anchor: string; readonly floor: number; readonly ticket: string } | null;
  readonly ledger: readonly LedgerEntry[];
  readonly liveLease: boolean;
}
function text(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 256) throw new Error("Invalid ownership text");
  return value;
}
function nullable(value: unknown): string | null {
  return value === null ? null : text(value);
}
/** Reads a deployment's managed-revision ownership evidence from the SQLite store. */
export function readRevisionEvidence(db: Pick<SqliteConnection, "prepare">, deploymentId: string): RevisionEvidence {
  text(deploymentId);
  const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map((row) => row.name));
  const version = ownershipVersion(db);
  const row = (sql: string) => db.prepare(sql).get(deploymentId);
  const pair = (value: Record<string, unknown> | undefined) => {
    if (value === undefined) return null;
    const generation = ownField(value, "generation");
    if (typeof generation !== "number") throw new Error("Invalid revision admission");
    integer(generation, 1);
    return Object.freeze({ generation, owner: text(ownField(value, "identity")) });
  };
  const admission = tables.has("studio_admission") ? pair(row("SELECT generation, identity FROM studio_admission WHERE deployment_id = ?")) : null;
  if (version === undefined) {
    if (["studio_admission_ledger", "studio_admission_floor", "studio_admission_base"].some((name) => tables.has(name))) throw new Error("Unversioned revision ledger");
    return Object.freeze({ ownership: tables.has("studio_admission") ? "legacy" : "none", admission, observed: admission, floor: null, ledger: [], liveLease: false });
  }
  if (version !== OWNERSHIP_VERSION) throw new Error("Unsupported revision ownership schema");
  const observed = pair(row("SELECT generation, identity FROM studio_admission_base WHERE deployment_id = ?"));
  const marker = row("SELECT anchor, floor, ticket FROM studio_admission_floor WHERE deployment_id = ?");
  const floor = marker === undefined ? null : Object.freeze({ anchor: text(ownField(marker, "anchor")), floor: Number(ownField(marker, "floor")), ticket: text(ownField(marker, "ticket")) });
  const ledger = db.prepare(`SELECT generation, operation_id, identity, expected_identity, ticket, binding FROM studio_admission_ledger
    WHERE deployment_id = ? ORDER BY generation`).all(deploymentId).map((entry) => Object.freeze({
    generation: Number(ownField(entry, "generation")), operationId: nullable(ownField(entry, "operation_id")), owner: text(ownField(entry, "identity")),
    expectedOwner: nullable(ownField(entry, "expected_identity")), ticket: nullable(ownField(entry, "ticket")), binding: nullable(ownField(entry, "binding"))
  }));
  // Contiguous from its anchor (floor marker, observed legacy base or 1), each edge naming its exact predecessor; the tail is admission.
  if ((floor !== null && observed !== null) || (floor !== null && (!Number.isSafeInteger(floor.floor) || floor.floor < 0))) throw new Error("Inconsistent revision floor");
  let previous: { generation: number; owner: string | null } = floor !== null ? { generation: floor.floor, owner: null } : observed ?? { generation: 0, owner: null };
  for (const [index, entry] of ledger.entries()) {
    if (entry.generation !== previous.generation + 1 || entry.expectedOwner !== previous.owner ||
        (index === 0 && floor !== null ? entry.ticket !== floor.ticket : entry.ticket !== null)) throw new Error("Incomplete revision ledger");
    previous = entry;
  }
  if ((admission?.generation ?? null) !== (previous.owner === null ? null : previous.generation) || (admission?.owner ?? null) !== previous.owner) {
    throw new Error("Unexplained revision admission");
  }
  const liveLease = admission !== null && db.prepare(`SELECT 1 FROM studio_runtime_leases WHERE identity = ? AND deployment_id = ?
    AND phase = 'active' AND expires_at > ${NOW}`).get(admission.owner, deploymentId) !== undefined;
  return Object.freeze({ ownership: "ledger", admission, observed, floor, ledger: Object.freeze(ledger), liveLease });
}

function ownField(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
}

/** Capture validated own identity fields; caller mutation cannot rebind a serving execution. */
export function copyRuntimeIdentity(given: RuntimeIdentity): RuntimeIdentity {
  const runtime: RuntimeIdentity = Object.assign(Object.create(null), {
    deploymentId: ownField(given, "deploymentId"), revision: ownField(given, "revision"),
    runtimeId: ownField(given, "runtimeId"), incarnation: ownField(given, "incarnation")
  });
  runtimeKey(runtime);
  return Object.freeze(runtime);
}

/** Copies only own fields before a call site opts into revision fencing. */
export function revisionOwner(owner: StudioRunOwner): (StudioRunOwner & { readonly runtime: RuntimeIdentity }) | undefined {
  const given = ownField(owner, "runtime");
  if (given === undefined) return undefined;
  const runtime: RuntimeIdentity = Object.assign(Object.create(null), {
    deploymentId: ownField(given, "deploymentId"), revision: ownField(given, "revision"),
    runtimeId: ownField(given, "runtimeId"), incarnation: ownField(given, "incarnation")
  });
  const pid = ownField(owner, "pid"), server = ownField(owner, "server"), attempt = ownField(owner, "attempt");
  try { runtimeKey(runtime); } catch { throw new Error("Revision ownership lost"); }
  if (typeof pid !== "number" || typeof server !== "string" || typeof attempt !== "string") throw new Error("Revision ownership lost");
  return { pid, server, attempt, runtime };
}

/** The owner's own runtime identity; an inherited one counts as none, so it can never select or write a revision row. */
export function ownRuntime(owner: StudioRunOwner | undefined): RuntimeIdentity | undefined {
  return owner === undefined ? undefined : revisionOwner(owner)?.runtime;
}

/** Checks Studio ownership using core's connection while core holds its own write transaction. */
export function guardRevisionOwnership(
  db: { prepare(sql: string): { get(...params: unknown[]): unknown } },
  runId: string,
  expectedOwner: unknown
): void {
  const attempt = ownField(expectedOwner, "attempt");
  const given = ownField(expectedOwner, "runtime");
  if (typeof attempt !== "string" || given === null || typeof given !== "object") throw new Error("Revision ownership lost");
  const runtime: RuntimeIdentity = Object.assign(Object.create(null), {
    deploymentId: ownField(given, "deploymentId"), revision: ownField(given, "revision"),
    runtimeId: ownField(given, "runtimeId"), incarnation: ownField(given, "incarnation")
  });
  let key: string | null;
  try {
    key = runtimeKey(runtime);
  } catch {
    throw new Error("Revision ownership lost");
  }
  if (key === null || !db.prepare(`SELECT 1 FROM studio_runtime_leases WHERE identity = ? AND phase IN ('active', 'draining') AND expires_at > ${NOW}`).get(key) ||
    !db.prepare("SELECT 1 FROM studio_runs WHERE id = ? AND owner_attempt = ? AND owner_runtime = ?").get(runId, attempt, key)) throw new Error("Revision ownership lost");
}

/** Opt-in synchronous Studio-connection gates, not core-save or server lifecycle integration. */
export class RevisionOwnership {
  constructor(private readonly db: SqliteConnection) {}
  register(identity: RuntimeIdentity, milliseconds: number): number {
    integer(milliseconds, 1_000, 300_000);
    this.db.prepare(`INSERT INTO studio_runtime_leases VALUES (?, ?, 1, ${NOW} + ?, 'prepared')`).run(runtimeKey(identity), identity.deploymentId, milliseconds);
    return 1;
  }
  renew(identity: RuntimeIdentity, sequence: number, milliseconds: number): number {
    integer(sequence, 1);
    integer(milliseconds, 1_000, 300_000);
    this.changed(changes(this.db.prepare(`UPDATE studio_runtime_leases SET sequence = sequence + 1, expires_at = ${NOW} + ?
      WHERE identity = ? AND sequence = ? AND phase IN ('prepared', 'active', 'draining') AND expires_at > ${NOW}`).run(milliseconds, runtimeKey(identity), sequence)));
    return sequence + 1;
  }
  revoke(identity: RuntimeIdentity, sequence: number): number {
    integer(sequence, 1);
    this.changed(changes(this.db.prepare("UPDATE studio_runtime_leases SET phase = 'revoked', sequence = sequence + 1 WHERE identity = ? AND sequence = ? AND phase IN ('prepared', 'active', 'draining')").run(runtimeKey(identity), sequence)));
    return sequence + 1;
  }
  /** Elects identity at expected generation; the exact request/receipt/predecessor ledger row commits with the admission CAS or neither does. */
  activate(identity: RuntimeIdentity, generation: number, sequence: number, registerMilliseconds?: number, election: ElectionRequest = {}): number {
    identity = copyRuntimeIdentity(identity);
    integer(generation);
    integer(sequence, 1);
    const operationId = ownField(election, "operationId"), ticket = ownField(election, "ticket"), binding = ownField(election, "binding");
    const given = ownField(election, "expectedOwner"), anchor = ownField(election, "anchor");
    const expectedOwner = given === undefined ? undefined : given === null ? null : runtimeKey(copyRuntimeIdentity(given as RuntimeIdentity));
    const anchorKey = anchor === undefined ? undefined : floorAnchorKey(anchor as FloorAnchor);
    const carriedStop = ownField(election, "carriedStop") === true;
    for (const value of [operationId, ticket, binding]) if (value !== undefined) text(value);
    return sqliteTransaction(this.db, () => {
      // Optional boot registration rolls back with a refused admission CAS.
      if (registerMilliseconds !== undefined) this.register(identity, registerMilliseconds);
      const key = runtimeKey(identity);
      const row = this.db.prepare(`SELECT sequence FROM studio_runtime_leases WHERE identity = ? AND phase IN ('prepared', 'active', 'draining') AND expires_at > ${NOW}`).get(key);
      if (row?.sequence !== sequence) throw new Error("Revision ownership lost");
      const current = this.db.prepare("SELECT identity FROM studio_admission WHERE deployment_id = ?").get(identity.deploymentId);
      const marker = this.db.prepare("SELECT anchor, floor, ticket FROM studio_admission_floor WHERE deployment_id = ?").get(identity.deploymentId);
      const predecessor = current === undefined ? null : text(ownField(current, "identity"));
      if (expectedOwner !== undefined && expectedOwner !== predecessor) throw new Error("Revision ownership lost");
      // Discard orphaned pending tickets belonging to dead (expired/revoked lease) or superseded incarnations
      // before checking preconditions (C1273), while keeping a live predecessor's pending tickets intact.
      if (revisionOverlapEnabled() && predecessor !== null &&
          this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'studio_admission_tickets'").get() !== undefined) {
        this.db.prepare(`UPDATE studio_admission_tickets SET state = 'cancelled'
          WHERE deployment_id = ? AND state = 'pending'
            AND (runtime_identity <> ? OR NOT EXISTS (
              SELECT 1 FROM studio_runtime_leases l WHERE l.identity = studio_admission_tickets.runtime_identity
                AND l.phase IN ('prepared', 'active', 'draining') AND l.expires_at > ${NOW}
            ))`).run(identity.deploymentId, predecessor);
      }
      assertAdmissionPreconditions(this.db, identity.deploymentId, identity.revision, generation, predecessor, carriedStop); // only with revision overlap on
      const explained = this.db.prepare(`SELECT generation, identity FROM studio_admission_ledger WHERE deployment_id = ? ORDER BY generation DESC LIMIT 1`).get(identity.deploymentId) ??
        this.db.prepare("SELECT generation, identity FROM studio_admission_base WHERE deployment_id = ?").get(identity.deploymentId);
      if (current === undefined) {
        // A ticketed floor elects only floor+1 with the installed A/ticket; an unmarked store keeps the legacy zero bootstrap.
        // Either way, like installFloor, only a deployment with no observed base or ledger history bootstraps.
        if (explained !== undefined || (marker === undefined ? generation !== 0 || ticket !== undefined || anchorKey !== undefined
          : marker.ticket !== ticket || marker.anchor !== anchorKey || marker.floor !== generation)) throw new Error("Revision ownership lost");
      } else if (ticket !== undefined || anchorKey !== undefined || explained?.generation !== generation || explained.identity !== predecessor) {
        throw new Error("Revision ownership lost"); // Never build on an admission the append-only history cannot explain (an unledgered jump).
      }
      // The ledger row comes first: the admission triggers refuse any write without it, and a failed CAS rolls both back.
      this.db.prepare("INSERT INTO studio_admission_ledger VALUES (?, ?, ?, ?, ?, ?, ?)").run(identity.deploymentId, generation + 1,
        operationId === undefined ? null : String(operationId), key, predecessor, ticket === undefined ? null : String(ticket), binding === undefined ? null : String(binding));
      this.changed(changes(current === undefined
        ? this.db.prepare("INSERT INTO studio_admission VALUES (?, ?, ?)").run(identity.deploymentId, generation + 1, key)
        : this.db.prepare("UPDATE studio_admission SET generation = generation + 1, identity = ? WHERE deployment_id = ? AND generation = ?").run(key, identity.deploymentId, generation)));
      this.db.prepare("UPDATE studio_runtime_leases SET phase = 'draining' WHERE deployment_id = ? AND phase = 'active'").run(identity.deploymentId);
      this.db.prepare("UPDATE studio_runtime_leases SET phase = 'active' WHERE identity = ?").run(key);
      if (revisionOverlapEnabled()) {
        this.db.prepare("UPDATE studio_revision_barrier SET state = 'released' WHERE deployment_id = ? AND state = 'holding' AND expected_generation = ?")
          .run(identity.deploymentId, generation);
      }
      return generation + 1;
    });
  }
  /** Installs the R-bound floor envelope A + its first ticket on a store with no managed admission history; ordinary rows stay. Exact replay is unchanged. */
  installFloor(anchor: FloorAnchor, ticket: string): void {
    const key = floorAnchorKey(anchor), deploymentId = text(ownField(anchor, "deploymentId")), floor = ownField(anchor, "floor");
    text(ticket);
    sqliteTransaction(this.db, () => {
      const marker = this.db.prepare("SELECT anchor, ticket FROM studio_admission_floor WHERE deployment_id = ?").get(deploymentId);
      if (marker !== undefined) {
        if (marker.anchor === key && marker.ticket === ticket) return;
        throw new Error("Revision floor mismatch");
      }
      if (["studio_admission", "studio_admission_ledger", "studio_admission_base"].some((table) =>
        this.db.prepare(`SELECT 1 FROM ${table} WHERE deployment_id = ?`).get(deploymentId) !== undefined)) throw new Error("Revision floor store already initialized");
      this.db.prepare("INSERT INTO studio_admission_floor VALUES (?, ?, ?, ?)").run(deploymentId, key, floor as number, ticket);
    });
  }
  /** Absent-admission CAS of exactly A + the old installed ticket to its replacement; a replay of the same replacement is unchanged. */
  replaceTicket(anchor: FloorAnchor, previous: string, next: string): void {
    const key = floorAnchorKey(anchor), deploymentId = text(ownField(anchor, "deploymentId"));
    if (text(previous) === text(next)) throw new Error("Revision ticket replacement must change the ticket");
    sqliteTransaction(this.db, () => {
      const marker = this.db.prepare("SELECT anchor, ticket FROM studio_admission_floor WHERE deployment_id = ?").get(deploymentId);
      if (marker === undefined || marker.anchor !== key) throw new Error("Revision floor mismatch");
      if (marker.ticket === next) return;
      if (marker.ticket !== previous || this.db.prepare("SELECT 1 FROM studio_admission WHERE deployment_id = ?").get(deploymentId) !== undefined ||
          this.db.prepare("SELECT 1 FROM studio_admission_ledger WHERE deployment_id = ?").get(deploymentId) !== undefined) throw new Error("Revision ownership lost");
      this.changed(changes(this.db.prepare("UPDATE studio_admission_floor SET ticket = ? WHERE deployment_id = ? AND ticket = ?").run(next, deploymentId, previous)));
    });
  }
  /** Bind a deployment stamp to its persisted active incarnation, never to an arbitrary lease.
   * No admission row preserves legacy startup; existing but mismatched/lost authority fails closed.
   * This is a snapshot only: the recorder rechecks current admission when it starts the attempt.
   */
  activeRuntime(deploymentId: string, revision: number): RuntimeIdentity | undefined {
    const row = this.db.prepare("SELECT identity FROM studio_admission WHERE deployment_id = ?").get(deploymentId);
    if (row === undefined) return undefined;
    const key = ownField(row, "identity");
    if (typeof key !== "string") throw new Error("Revision ownership lost");
    const runtime = copyRuntimeIdentity(JSON.parse(key) as RuntimeIdentity);
    if (runtime.deploymentId !== deploymentId || runtime.revision !== revision || runtimeKey(runtime) !== key ||
        !this.db.prepare(`SELECT 1 FROM studio_runtime_leases WHERE identity = ? AND deployment_id = ?
          AND phase = 'active' AND expires_at > ${NOW}`).get(key, deploymentId)) throw new Error("Revision ownership lost");
    return runtime;
  }
  /** Resolve the current generation; withAdmission rechecks it atomically with the write. */
  withCurrentAdmission<T>(identity: RuntimeIdentity, write: () => T): T {
    const deploymentId = ownField(identity, "deploymentId");
    if (typeof deploymentId !== "string") throw new Error("Revision ownership lost");
    const row = this.db.prepare("SELECT generation FROM studio_admission WHERE deployment_id = ? AND identity = ?")
      .get(deploymentId, runtimeKey(identity));
    const generation = ownField(row, "generation");
    if (typeof generation !== "number") throw new Error("Revision ownership lost");
    return this.withAdmission(identity, generation, write);
  }
  /**
   * Throws unless `identity` is its deployment's current admitted generation and holds a live lease. It writes nothing:
   * called inside a transaction the caller already holds, it is checked atomically with that transaction's writes.
   */
  assertCurrentAdmission(identity: RuntimeIdentity): void {
    const runtime = copyRuntimeIdentity(identity);
    const key = runtimeKey(runtime);
    const deploymentId = ownField(runtime, "deploymentId");
    if (typeof deploymentId !== "string" ||
        !this.db.prepare(`SELECT 1 FROM studio_runtime_leases WHERE identity = ? AND phase IN ('active', 'draining') AND expires_at > ${NOW}`).get(key) ||
        !this.db.prepare("SELECT 1 FROM studio_admission WHERE deployment_id = ? AND identity = ?").get(deploymentId, key)) {
      throw new Error("Revision ownership lost");
    }
  }
  withAdmission<T>(identity: RuntimeIdentity, generation: number, write: () => T): T {
    integer(generation, 1);
    return this.write(identity, () => {
      if (!this.db.prepare("SELECT 1 FROM studio_admission WHERE deployment_id = ? AND generation = ? AND identity = ?").get(identity.deploymentId, generation, runtimeKey(identity))) throw new Error("Revision ownership lost");
    }, write);
  }
  withAttempt<T>(runId: string, owner: StudioRunOwner, write: () => T): T {
    const expected = revisionOwner(owner);
    if (expected === undefined) throw new Error("Revision identity required");
    return this.write(expected.runtime, () => {
      if (!this.db.prepare("SELECT 1 FROM studio_runs WHERE id = ? AND owner_attempt = ? AND owner_runtime = ?").get(runId, expected.attempt, runtimeKey(expected.runtime))) throw new Error("Revision ownership lost");
    }, write);
  }
  /** Transfer or end only this boot's accepted queue, even after admission moves on. */
  withQueuedRun<T>(runId: string, identity: RuntimeIdentity, write: () => T): T {
    const runtime = copyRuntimeIdentity(identity);
    return this.write(runtime, () => {
      const row = this.db.prepare(`SELECT p.policy_json FROM studio_runs r JOIN studio_run_policies p ON p.run_id = r.id
        WHERE r.id = ? AND r.status = 'queued' AND r.owner_attempt IS NULL`).get(runId);
      const policy = ownField(row, "policy_json");
      const given = typeof policy === "string" ? ownField(ownField(JSON.parse(policy), "queuedBy"), "runtime") : undefined;
      if (given === undefined || runtimeKey(copyRuntimeIdentity(given as RuntimeIdentity)) !== runtimeKey(runtime)) {
        throw new Error("Revision ownership lost");
      }
    }, write);
  }
  /** Recheck the same queued incarnation and revoke its expired lease in the recovery write. */
  withExpiredQueue(runId: string, identity: RuntimeIdentity, recover: () => boolean): boolean {
    const key = runtimeKey(copyRuntimeIdentity(identity));
    return sqliteTransaction(this.db, () => {
      const row = this.db.prepare(`SELECT p.policy_json FROM studio_runs r JOIN studio_run_policies p ON p.run_id = r.id
        WHERE r.id = ? AND r.status = 'queued' AND r.owner_attempt IS NULL`).get(runId);
      if (typeof row?.policy_json !== "string") return false;
      const given = ownField(ownField(JSON.parse(row.policy_json), "queuedBy"), "runtime");
      if (given === undefined || runtimeKey(copyRuntimeIdentity(given as RuntimeIdentity)) !== key) return false;
      const revoked = changes(this.db.prepare(`UPDATE studio_runtime_leases SET phase = 'revoked', sequence = sequence + 1
        WHERE identity = ? AND phase IN ('prepared', 'active', 'draining') AND expires_at <= ${NOW}`).run(key));
      if (revoked !== 1 && !this.db.prepare("SELECT 1 FROM studio_runtime_leases WHERE identity = ? AND phase = 'revoked'").get(key)) return false;
      return recover();
    });
  }
  private write<T>(identity: RuntimeIdentity, check: () => void, write: () => T): T {
    if (write.constructor.name === "AsyncFunction") throw new Error("Ownership callbacks must be synchronous");
    return sqliteTransaction(this.db, () => {
      if (!this.db.prepare(`SELECT 1 FROM studio_runtime_leases WHERE identity = ? AND phase IN ('active', 'draining') AND expires_at > ${NOW}`).get(runtimeKey(identity))) throw new Error("Revision ownership lost");
      check();
      const result = write();
      if (result != null && (typeof result === "object" || typeof result === "function") && "then" in result) throw new Error("Ownership callbacks must be synchronous");
      return result;
    });
  }
  private changed(count: number): void {
    if (count !== 1) throw new Error("Revision ownership lost");
  }
}
