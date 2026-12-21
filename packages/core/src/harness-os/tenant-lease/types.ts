/**
 * @module harness-os/tenant-lease/types
 *
 * The ownership contract that lets MORE THAN ONE server run over one shared control plane.
 *
 * ## Why a token and not a TTL
 *
 * A lease TTL cannot make ownership safe. A GC pause, a `SIGSTOP`, a full disk, or a network
 * partition can stall the holder past its own expiry while it still BELIEVES it holds the tenant.
 * When it wakes it will happily write. Any design whose only defense is "the lease had not expired
 * when I checked" is a design that eventually double-writes.
 *
 * So the lease is NOT the safety mechanism. The {@link TenantLeaseRecord.token} is:
 *
 *   1. Every acquire or steal mints a STORE-SIDE monotonic token for that tenant. Tokens never
 *      repeat and never decrease, across restarts and across nodes.
 *   2. Every durable write carries the token it was authorized under.
 *   3. The store REFUSES a write whose token is below the current one - atomically, in the same
 *      statement that reads it. A fenced-out owner cannot write, no matter what it believes.
 *
 * The TTL only decides WHEN a presumed-dead owner's tenant may be taken over. Correctness under a
 * wrong guess comes from the token. This is the classic fencing-token discipline, and it is the one
 * property that distinguishes this from the single-writer lockfile it replaces.
 *
 * ## Synchronous by construction
 *
 * Every method here is synchronous, matching the house durability discipline (see
 * `../runtime/persistence.js`): a durable decision is committed before the call returns, so a hard
 * kill at any instant cannot leave an authorized-but-unrecorded write. The SQLite and Postgres
 * backends are both synchronous for the same reason.
 */

/** Protocol tag carried by every record this plane persists. */
export const OMEGA_TENANT_LEASE_PROTOCOL = "omega-tenant-lease/v1" as const;

/** Largest tenant / owner identifier accepted, in UTF-8 bytes. */
export const MAX_TENANT_LEASE_ID_BYTES = 256;

/** Default lease lifetime. A holder renews well inside this; a dead holder is takeable after it. */
export const DEFAULT_TENANT_LEASE_TTL_MS = 30_000;

/** Default renew cadence. Deliberately far below the TTL so scheduling jitter never self-fences. */
export const DEFAULT_TENANT_LEASE_RENEW_MS = 10_000;

/**
 * One tenant's current ownership, as the STORE sees it. `token` is the fencing token: monotonic
 * per tenant, never reused, and the only value a write is authorized against.
 */
export interface TenantLeaseRecord {
  readonly protocol: typeof OMEGA_TENANT_LEASE_PROTOCOL;
  readonly tenantId: string;
  /** The node/process that holds the tenant right now. */
  readonly ownerId: string;
  /** Monotonic, non-reused fencing token. Strictly increases on every acquire/steal. */
  readonly token: number;
  readonly acquiredAtMs: number;
  /** Wall-clock instant after which another owner may STEAL this tenant. */
  readonly expiresAtMs: number;
  /** How many times this tenant has changed hands. Diagnostics only; never an authorization input. */
  readonly handoverCount: number;
}

/** One durable entry written under an authorized token into a tenant's fenced journal. */
export interface FencedJournalEntry {
  /** Store-assigned, strictly increasing per tenant. */
  readonly seq: number;
  readonly tenantId: string;
  /** The owner that wrote it, and the token it was authorized under. */
  readonly ownerId: string;
  readonly token: number;
  readonly writtenAtMs: number;
  /** Caller payload, persisted verbatim as JSON. */
  readonly payload: unknown;
}

/** Input for an atomic acquire-or-steal. */
export interface TenantLeaseAcquireInput {
  readonly tenantId: string;
  readonly ownerId: string;
  readonly nowMs: number;
  readonly ttlMs: number;
}

/** Input for a renew. A renew never steals: a non-holder is refused. */
export interface TenantLeaseRenewInput {
  readonly tenantId: string;
  readonly ownerId: string;
  readonly token: number;
  readonly nowMs: number;
  readonly ttlMs: number;
}

/** Input for a release. Releasing a tenant you no longer hold is a no-op, never a steal. */
export interface TenantLeaseReleaseInput {
  readonly tenantId: string;
  readonly ownerId: string;
  readonly token: number;
}

/** Input for a fenced durable write. */
export interface FencedAppendInput {
  readonly tenantId: string;
  readonly ownerId: string;
  readonly token: number;
  readonly nowMs: number;
  readonly payload: unknown;
}

/**
 * The durable backend. Two real implementations ship: `./sqlite-store.js` (single host, real
 * transactions) and `./postgres-store.js` (many hosts). `./memory-store.js` is a declared FIXTURE.
 *
 * IMPLEMENTATION CONTRACT - each method must be ONE atomic statement or transaction. A
 * read-then-decide-then-write across two round trips reintroduces exactly the race the token exists
 * to close, and the shared conformance suite is written to catch it.
 */
export interface TenantLeaseStore {
  /** Backend discriminator, surfaced in errors and receipts. */
  readonly kind: string;
  /** True only for a backend that many processes can genuinely share. A fixture must report false. */
  readonly supportsMultiWriter: boolean;

  /**
   * Acquire the tenant, or STEAL it when the current holder's lease has expired. Returns the new
   * record on success. Returns `undefined` when a DIFFERENT owner holds an unexpired lease - that is
   * an ordinary outcome, not an error. Re-acquiring a tenant this owner already holds mints a FRESH
   * token (it is a new ownership epoch, so any write still in flight under the old token is fenced).
   */
  acquire(input: TenantLeaseAcquireInput): TenantLeaseRecord | undefined;

  /**
   * Extend an owned lease. Returns `undefined` when this (owner, token) pair is no longer current -
   * the caller has been fenced out and must stop touching the tenant immediately.
   */
  renew(input: TenantLeaseRenewInput): TenantLeaseRecord | undefined;

  /**
   * `renew` without holding the caller's thread while the store answers: same statement, same result.
   * Optional; the manager's heartbeat uses it when present, so renewing many tenants never freezes the
   * process. The Postgres store has it.
   */
  renewAsync?(input: TenantLeaseRenewInput): Promise<TenantLeaseRecord | undefined>;

  /** Give the tenant up early. A no-op unless this exact (owner, token) is still current. */
  release(input: TenantLeaseReleaseInput): void;

  /** Current ownership, or `undefined` when the tenant has never been held. */
  read(tenantId: string): TenantLeaseRecord | undefined;

  /**
   * Append to the tenant's durable journal IFF `token` is the current one, checked atomically with
   * the write. Throws {@link TenantLeaseError} `fenced_out` otherwise - the refusal happens in the
   * store, so a stale owner cannot write even if its own view says it is still the holder.
   */
  appendFenced(input: FencedAppendInput): FencedJournalEntry;

  /** Read the journal, oldest first, optionally only entries after `afterSeq`. */
  readFenced(tenantId: string, afterSeq?: number): readonly FencedJournalEntry[];

  /** Release backend resources. Idempotent. */
  close(): void;
}

/** Typed failure codes for this plane. */
export type TenantLeaseErrorCode =
  | "invalid_options"
  | "invalid_id"
  | "lease_held"
  | "not_holder"
  | "fenced_out"
  | "corrupt_state"
  | "sqlite_unavailable"
  | "store_unavailable";

/** The one error type this plane throws. */
export class TenantLeaseError extends Error {
  readonly code: TenantLeaseErrorCode;
  /** Present on `fenced_out` / `not_holder`: the token the store considers current. */
  readonly currentToken?: number;
  /** Present on `lease_held` / `fenced_out`: who the store considers the owner. */
  readonly currentOwnerId?: string;

  constructor(
    code: TenantLeaseErrorCode,
    message: string,
    details?: { readonly currentToken?: number; readonly currentOwnerId?: string }
  ) {
    super(message);
    this.name = "TenantLeaseError";
    this.code = code;
    if (details?.currentToken !== undefined) {
      this.currentToken = details.currentToken;
    }
    if (details?.currentOwnerId !== undefined) {
      this.currentOwnerId = details.currentOwnerId;
    }
  }
}

/** The accepted identifier shape, matching the house binding-id rule used elsewhere in the OS. */
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:#-]*$/u;

const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/u;

/** Validate a tenant or owner identifier. Rejects empty, oversized, and control-character ids. */
export function tenantLeaseIdentifier(value: string, field: string): string {
  if (typeof value !== "string") {
    throw new TenantLeaseError("invalid_id", `${field} must be a string.`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new TenantLeaseError("invalid_id", `${field} must be a non-empty identifier.`);
  }
  if (Buffer.byteLength(trimmed, "utf8") > MAX_TENANT_LEASE_ID_BYTES) {
    throw new TenantLeaseError(
      "invalid_id",
      `${field} must be at most ${MAX_TENANT_LEASE_ID_BYTES} UTF-8 bytes.`
    );
  }
  if (CONTROL_CHARACTER.test(trimmed)) {
    throw new TenantLeaseError("invalid_id", `${field} must not contain control characters.`);
  }
  if (!IDENTIFIER.test(trimmed)) {
    throw new TenantLeaseError(
      "invalid_id",
      `${field} must match ${String(IDENTIFIER)} - an id that varies only by whitespace or case-folding is an ` +
        "ownership ambiguity, and ownership is the one thing this plane may never be ambiguous about."
    );
  }
  return trimmed;
}

/** Validate a millisecond duration used as a TTL or interval. */
export function tenantLeaseDuration(value: number, field: string): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new TenantLeaseError("invalid_options", `${field} must be a positive integer of milliseconds.`);
  }
  return value;
}

/** Validate a wall-clock instant supplied by an injected clock. */
export function tenantLeaseInstant(value: number, field: string): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new TenantLeaseError("invalid_options", `${field} must be a non-negative integer of milliseconds.`);
  }
  return value;
}

/** Validate a fencing token. Tokens are positive safe integers; 0 means "never held". */
export function tenantLeaseToken(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TenantLeaseError("invalid_options", `${field} must be a positive safe integer.`);
  }
  return value;
}

/** Guard a store-read record before it is trusted as ownership. */
export function isTenantLeaseRecord(value: unknown): value is TenantLeaseRecord {
  if (value === null || typeof value !== "object") {
    return false;
  }
  const record = value as Partial<TenantLeaseRecord>;
  return (
    record.protocol === OMEGA_TENANT_LEASE_PROTOCOL &&
    typeof record.tenantId === "string" &&
    record.tenantId.length > 0 &&
    typeof record.ownerId === "string" &&
    record.ownerId.length > 0 &&
    Number.isSafeInteger(record.token) &&
    (record.token as number) > 0 &&
    Number.isSafeInteger(record.acquiredAtMs) &&
    Number.isSafeInteger(record.expiresAtMs) &&
    Number.isSafeInteger(record.handoverCount)
  );
}
