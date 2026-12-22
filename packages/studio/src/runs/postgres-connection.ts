// The Postgres run store's connection (A7 slice a1): one concern. It imports `pg` by a literal specifier, so the
// released CLI inlines it (nothing is resolved from wherever omega is installed); opens one pool per store handle, each
// connection's search_path set to the store's schema; and runs statements and transactions on it. The connection string
// is used to connect and nowhere else: never logged, never in an error. An error from the database keeps its SQLSTATE
// only (as core's PostgresWorkflowRunStoreError does), so no statement text, value or address leaks through it.
//
// Every connection field comes from the URL (postgresClientConfig): host, port, user, database and sslmode must be in it,
// and the client is built from those values, never from a connection string, so pg's environment defaults (PGHOST,
// PGPORT, PGUSER, PGPASSWORD, PGDATABASE, PGSSLMODE, PGOPTIONS, PGAPPNAME) and ~/.pgpass cannot redirect, downgrade or
// fill a connection.

import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import { isIP } from "node:net";
// @ts-expect-error pg ships no type declarations; PgModule below is the surface the store uses.
import pg from "pg";

/** The parts of a `pg` query result the store reads. */
export interface PostgresRows {
  readonly rows: readonly Record<string, unknown>[];
  readonly rowCount: number | null;
}

/** One pooled connection: the store runs a transaction's statements on it. */
export interface PostgresClient {
  query(text: string, values?: readonly unknown[]): Promise<PostgresRows>;
  release(error?: Error | boolean): void;
  on(event: "error", listener: (error: Error) => void): unknown;
  off(event: "error", listener: (error: Error) => void): unknown;
}

/** The parts of a `pg` Pool the store uses. */
export interface PostgresPool {
  query(text: string, values?: readonly unknown[]): Promise<PostgresRows>;
  connect(): Promise<PostgresClient>;
  end(): Promise<void>;
  on(event: "error", listener: (error: Error) => void): unknown;
}

interface PgModule {
  readonly Pool: new (config: Record<string, unknown>) => PostgresPool;
  readonly Client: new (config: Record<string, unknown>) => {
    connect(): Promise<void>; query(text: string): Promise<unknown>; end(): Promise<void>; on(event: "error", listener: (error: Error) => void): unknown;
  };
}

/** A failed database call: its SQLSTATE (or the driver's error code) only. */
export class PostgresStudioRunStoreError extends Error {
  constructor(readonly operation: string, readonly sqlState: string | undefined) {
    super(`The Postgres run store could not ${operation}${sqlState === undefined ? "" : ` (SQLSTATE ${sqlState})`}.`);
    this.name = "PostgresStudioRunStoreError";
  }
}

/** A plain lower-case identifier of at most 63 characters, not starting with a digit: safe to quote into DDL. */
function plainIdentifier(value: string): boolean {
  if (value.length === 0 || value.length > 63) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    const letter = (code >= 97 && code <= 122) || code === 95, digit = code >= 48 && code <= 57;
    if (!letter && !(digit && index > 0)) return false;
  }
  return true;
}

/** A schema name the store accepts: a plain lower-case identifier, so it is safe to quote into DDL. */
export function postgresSchemaName(schema: string): string {
  if (typeof schema !== "string" || !plainIdentifier(schema)) {
    throw new Error("A Postgres run store schema is a lower-case identifier: letters, digits and underscores, at most 63, not starting with a digit.");
  }
  return schema;
}

const driver = pg as PgModule;

/** A refused run store URL: the message is fixed and names no part of the URL. */
export class StudioRunStoreUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StudioRunStoreUrlError";
  }
}

const URL_FIELDS = "The run store URL must name host, port, user, database and sslmode (disable, require, verify-ca or verify-full), "
  + "with sslrootcert the only other parameter; PG* environment variables and ~/.pgpass are not read.";
const SSL_MODES = new Set(["disable", "require", "verify-ca", "verify-full"]);
const URL_PARAMS = new Set(["sslmode", "sslrootcert"]);

/**
 * The pg client settings for `url`, every field taken from the URL and none left for pg to fill from its environment.
 * The password is a function, so pg never falls back to PGPASSWORD or ~/.pgpass (an empty one included). Throws a
 * value-free StudioRunStoreUrlError for any URL that leaves a field out or names something else.
 */
export function postgresClientConfig(url: string): Record<string, unknown> {
  const refuse = () => new StudioRunStoreUrlError(URL_FIELDS);
  let parsed: URL;
  try { parsed = new URL(url); } catch { throw refuse(); }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new StudioRunStoreUrlError("The run store URL must be a postgres:// or postgresql:// URL.");
  }
  for (const key of parsed.searchParams.keys()) if (!URL_PARAMS.has(key)) throw refuse();
  if (parsed.searchParams.getAll("sslmode").length !== 1 || parsed.searchParams.getAll("sslrootcert").length > 1) throw refuse();
  const sslmode = parsed.searchParams.get("sslmode") ?? "";
  if (!SSL_MODES.has(sslmode)) throw refuse();
  const decode = (value: string): string => { try { return decodeURIComponent(value); } catch { throw refuse(); } };
  let host = decode(parsed.hostname);
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  if (host === "" || host.includes("/")) throw refuse();
  const port = Number(parsed.port);
  if (parsed.port === "" || !Number.isInteger(port) || port < 1 || port > 65_535) throw refuse();
  const user = decode(parsed.username);
  const database = decode(parsed.pathname.replace(/^\//u, ""));
  if (user === "" || database === "" || database.includes("/")) throw refuse();
  const password = decode(parsed.password);
  const rootCert = parsed.searchParams.get("sslrootcert");
  let ca: string | undefined;
  if (rootCert !== null) {
    if (sslmode === "disable" || rootCert === "") throw refuse();
    try { ca = readFileSync(rootCert, "utf8"); } catch { throw refuse(); }
  }
  // libpq: `require` with a root certificate verifies the chain, as verify-ca does.
  const mode = sslmode === "require" && ca !== undefined ? "verify-ca" : sslmode;
  const ssl = mode === "disable" ? false
    : mode === "require" ? { rejectUnauthorized: false }
    : mode === "verify-ca" ? { rejectUnauthorized: true, checkServerIdentity: () => undefined, ...(ca === undefined ? {} : { ca }) }
    : { rejectUnauthorized: true, ...(isIP(host) === 0 ? { servername: host } : {}), ...(ca === undefined ? {} : { ca }) };
  return {
    host, port, user, database, ssl,
    password: () => password,
    application_name: "omega-studio-run-store",
    client_encoding: "UTF8"
  };
}

function sqlStateOf(error: unknown): string | undefined {
  const code = typeof error === "object" && error !== null && Object.hasOwn(error, "code") ? (error as { code: unknown }).code : undefined;
  return typeof code === "string" && /^[0-9A-Z_]{2,32}$/.test(code) ? code : undefined;
}

/** Rethrows a driver error as PostgresStudioRunStoreError; the store's own errors (ownership lost and others) pass through. */
export function storeError(operation: string, error: unknown): never {
  if (error instanceof PostgresStudioRunStoreError) throw error;
  const driver = typeof error === "object" && error !== null && (Object.hasOwn(error, "severity") || Object.hasOwn(error, "code") || Object.hasOwn(error, "errno"));
  if (driver || !(error instanceof Error)) throw new PostgresStudioRunStoreError(operation, sqlStateOf(error));
  throw error;
}

/** Opens one pool on `url` whose connections use `schema`. Idle-connection errors are dropped, never printed. */
export async function openPostgresPool(url: string, schema: string, max: number): Promise<PostgresPool> {
  const pool = new driver.Pool({ ...postgresClientConfig(url), max, options: `-c search_path=${postgresSchemaName(schema)}` });
  pool.on("error", () => undefined);
  return pool;
}

/** Runs one administrative statement on a fresh connection to `url` (schema setup and teardown), then closes it. */
export async function postgresAdmin(url: string, statement: string, operation: string): Promise<void> {
  // options is set so PGOPTIONS cannot add server settings; schema statements name their schema.
  const client = new driver.Client({ ...postgresClientConfig(url), options: "-c search_path=public" });
  client.on("error", () => undefined);
  try {
    await client.connect();
    await client.query(statement);
  } catch (error) {
    storeError(operation, error);
  } finally {
    await client.end().catch(() => undefined);
  }
}

/**
 * An ambient transaction (ambientTransaction): while it is open, `query` and `transaction` on its pool run on its
 * connection, a nested `transaction` as a savepoint, so a store call made inside joins it. Closed at its commit or rollback:
 * work the body started that outlives it (a timer, a background task) goes back to the pool.
 */
interface Ambient { readonly pool: PostgresPool; readonly sql: Transact; open: boolean; savepoints: number }
const ambient = new AsyncLocalStorage<Ambient>();

function ambientOn(pool: PostgresPool): Ambient | undefined {
  const current = ambient.getStore();
  return current !== undefined && current.open && current.pool === pool ? current : undefined;
}

/** Whether an ambient transaction of this pool is open in the current async context (its statements commit or roll back with it). */
export function inAmbientTransaction(pool: PostgresPool): boolean { return ambientOn(pool) !== undefined; }

/** One statement on the pool (on the open ambient transaction of this pool, when there is one). */
export async function query(pool: PostgresPool, operation: string, text: string, values: readonly unknown[] = []): Promise<PostgresRows> {
  const joined = ambientOn(pool);
  if (joined !== undefined) return joined.sql(text, values);
  try {
    return await pool.query(text, values);
  } catch (error) {
    storeError(operation, error);
  }
}

/**
 * Checks a connection out of the pool with an error listener on it for as long as it is out: the server dropping it
 * would otherwise be an unhandled 'error' event that ends the process. A connection that errored is discarded on release.
 */
export async function checkOut(pool: PostgresPool, operation: string): Promise<{ readonly client: PostgresClient; release(broken?: boolean): void }> {
  let client: PostgresClient;
  try {
    client = await pool.connect();
  } catch (error) {
    storeError(operation, error);
  }
  let failed = false;
  const onError = () => { failed = true; };
  client.on("error", onError);
  return {
    client,
    release: (broken = false) => {
      client.off("error", onError);
      client.release(broken || failed);
    }
  };
}

/** A statement inside a transaction. */
export type Transact = (text: string, values?: readonly unknown[]) => Promise<PostgresRows>;

/**
 * Runs `body` in one transaction on one pooled connection: committed when it returns, rolled back when it throws (its
 * error is rethrown as is, after the rollback). A connection whose rollback failed is discarded, not reused. Always READ
 * COMMITTED, whatever the server or role default: a write that waited on a lock must then see the winner's committed row.
 */
export async function transaction<T>(pool: PostgresPool, operation: string, body: (sql: Transact) => Promise<T>): Promise<T> {
  const joined = ambientOn(pool);
  if (joined !== undefined) {
    // Inside an ambient transaction: a savepoint, so this body's failure undoes only its own statements.
    const name = `omega_savepoint_${++joined.savepoints}`;
    await joined.sql(`SAVEPOINT ${name}`);
    try {
      const result = await body(joined.sql);
      await joined.sql(`RELEASE SAVEPOINT ${name}`);
      return result;
    } catch (failure) {
      await joined.sql(`ROLLBACK TO SAVEPOINT ${name}`).catch(() => undefined);
      throw failure;
    }
  }
  return outerTransaction(pool, operation, body, false);
}

/**
 * Like `transaction`, and while `body` runs every `query` and `transaction` on this pool from its async context joins it:
 * the statements of store calls made inside commit or roll back with it. Inside another one on the same pool, it is that one.
 */
export async function ambientTransaction<T>(pool: PostgresPool, operation: string, body: () => Promise<T>): Promise<T> {
  if (ambientOn(pool) !== undefined) return body();
  return outerTransaction(pool, operation, () => body(), true);
}

async function outerTransaction<T>(pool: PostgresPool, operation: string, body: (sql: Transact) => Promise<T>, shared: boolean): Promise<T> {
  const { client, release } = await checkOut(pool, operation);
  const sql: Transact = async (text, values = []) => {
    try {
      return await client.query(text, values);
    } catch (error) {
      storeError(operation, error);
    }
  };
  let broken = false;
  const state: Ambient = { pool, sql, open: true, savepoints: 0 };
  try {
    await sql("BEGIN ISOLATION LEVEL READ COMMITTED");
    const result = shared ? await ambient.run(state, () => body(sql)) : await body(sql);
    state.open = false;
    await sql("COMMIT");
    return result;
  } catch (failure) {
    state.open = false;
    try {
      await client.query("ROLLBACK");
    } catch {
      broken = true;
    }
    throw failure;
  } finally {
    state.open = false;
    release(broken);
  }
}

/** The database clock in milliseconds since the epoch, per statement (as SQLite's unixepoch('subsec') is). */
export const NOW_MS = "(extract(epoch from clock_timestamp()) * 1000)::bigint";

/** The barrier a run store's content writes wait on (the shared mask set's, postgres-secret-masks.ts); unset: none. */
export interface PostgresContentBarrier { current?: () => Promise<void> }

/**
 * A write of run content: an event, a run row (its input, steps and checkpoints), core's run record or one of its appended
 * checkpoints, an interrupt or a run notice.
 */
const CONTENT_WRITE = /\b(?:INSERT\s+INTO|UPDATE)\s+(?:"[^"]+"\.)?"?(?:studio_run_events|studio_runs|omega_workflow_runs(?:_checkpoints)?|studio_interrupts|studio_interrupt_events|studio_run_notices)\b/i;

/** True for a statement that writes run content (barrierPool waits before it). */
export function isPostgresContentWrite(text: string): boolean {
  return CONTENT_WRITE.test(text);
}

/**
 * `pool` with every write of run content waiting on `barrier.current` first, on the pool and on each connection it hands out
 * (a transaction's statements included). The barrier throwing fails that statement, so its transaction rolls back: nothing a
 * mask was owed for is stored without it. Every other statement passes straight through.
 */
export function barrierPool(pool: PostgresPool, barrier: PostgresContentBarrier): PostgresPool {
  const wait = async (text: string): Promise<void> => {
    const current = barrier.current;
    if (current !== undefined && isPostgresContentWrite(text)) await current();
  };
  const wrapped = new WeakMap<PostgresClient, PostgresClient>();
  return {
    query: async (text, values) => { await wait(text); return pool.query(text, values); },
    connect: async () => {
      const client = await pool.connect();
      let gated = wrapped.get(client);
      if (gated === undefined) {
        gated = {
          query: async (text, values) => { await wait(text); return client.query(text, values); },
          release: (error) => client.release(error),
          on: (event, listener) => client.on(event, listener),
          off: (event, listener) => client.off(event, listener)
        };
        wrapped.set(client, gated);
      }
      return gated;
    },
    end: () => pool.end(),
    on: (event, listener) => pool.on(event, listener)
  };
}
