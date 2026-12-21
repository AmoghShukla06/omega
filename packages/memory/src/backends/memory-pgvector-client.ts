import { spawn } from "node:child_process";
import { splitPostgresConnectionPassword } from "../event-log/postgres-store.js";
import { parsePostgresTcpUrl, PgVectorTcpConnectionPool } from "./memory-pgvector-pool.js";
/**
 * THE TRANSPORT for the pgvector memory backend — deliberately the smallest thing that can carry SQL.
 *
 * ## Why a `psql` subprocess and not a driver
 *
 * `packages/core` has NO PostgreSQL dependency and adding one is a product-boundary change: `pg` pulls
 * a native-ish tree into the package every consumer of this repo installs, to serve a backend most of
 * them will never configure. `event-log/postgres-store.ts` already faced this exact choice and
 * answered it the same way — an injectable {@link PgVectorQueryClient} with a `psql` bridge as the
 * default — so this module follows the house pattern rather than inventing a second one.
 *
 * The cost is real and is stated rather than hidden: one process spawn per query, ~5-15 ms of fork
 * overhead on top of the server's own time. That is why the store batches — one round trip per
 * `search`, one per `vectorSearch` — instead of issuing a query per record. A deployment that wants
 * the wire protocol supplies its own client; the interface below is the entire contract it must meet.
 *
 * ## Parameters are dollar-quoted JSON, and that is a security decision
 *
 * A subprocess bridge cannot use bind parameters, so the payload is passed as ONE `jsonb` literal in
 * dollar quotes and unpacked server-side (`jsonb_array_elements`, `->>`). Dollar quoting is immune to
 * quote-escaping attacks by construction: there is no escape sequence inside `$tag$...$tag$`, so no
 * arrangement of quotes, backslashes or newlines in a record's content can terminate the literal.
 * {@link dollarQuote} picks a tag that does not occur in the payload and ASSERTS the choice, so the
 * one way this could fail is a thrown error rather than an injection. `memory-pgvector.test.ts` feeds
 * it `$$`, `$omega$`, `'; DROP TABLE`, backslashes and newlines and asserts the values round-trip.
 */

/** The minimum a transport must do: run the SQL text it is given, hand back parsed JSON rows. */
export interface PgVectorQueryClient {
  /**
   * Run `sql`, substituting the literal token `:payload` with `payload` as a dollar-quoted `jsonb`.
   *
   * Returns the PARSED JSON VALUE the statement selected — callers wrap their own `SELECT` in
   * `json_agg`, so that value is normally an array — or `undefined` for a statement that selected
   * nothing (DDL, `INSERT` without `RETURNING`). The value, not a row list: a bridge that handed back
   * `[{ out: [...] }]` would make every read look like an empty database (a real bug in this file,
   * caught only because the probe runs against a real server).
   *
   * An `ann`-mode read is one text, `BEGIN; SET LOCAL ...; SELECT ...; COMMIT;`: return the SELECT's
   * value. It runs its own transaction, so the store first sends a check, and refuses the read when the
   * session has a transaction open, sending nothing more. When a read fails, the store sends `ROLLBACK;`
   * through this client next, so a session you reuse (one `pg.Client`, a pool client) is not left aborted.
   */
  query(sql: string, payload?: unknown): Promise<unknown>;
  close?(): void | Promise<void>;
}

/**
 * Options for `createPsqlBridge`, which runs each SQL statement through the `psql` command-line client, sending
 * the statement on standard input.
 */
export interface PsqlBridgeOptions {
  /**
   * libpq connection string. When omitted, `psql` reads the `PG*` environment variables. Without `commandArgs`,
   * its password is passed to `psql` as `PGPASSWORD` instead of on the command line; with `commandArgs`, the
   * whole string, password included, is passed as an argument.
   */
  readonly connectionString?: string;
  /**
   * The program to run.
   *
   * @default "psql"
   */
  readonly command?: string;
  /**
   * Arguments placed before the `psql` arguments, for reaching a `psql` that is not on `PATH`, for example
   * `["exec", "-i", "<container>", "psql"]` with `command: "docker"`. Behind such a wrapper the password cannot
   * be passed as `PGPASSWORD`, so supply it inside the wrapper (for example with `-e PGPASSWORD` or a `.pgpass`
   * file) to keep it off the command line.
   *
   * @default []
   */
  readonly commandArgs?: readonly string[];
  /**
   * Per-statement timeout, in milliseconds. A statement that runs longer is rejected with a timeout error. The clock
   * starts once the statement has a connection slot; a connection the server refuses as full is retried for this long.
   *
   * @default 30000
   */
  readonly timeoutMs?: number;
  /**
   * Most `psql` processes, and so Postgres connections, this process runs at once for one connection string.
   * The cap is shared by every bridge in the process with the same connection string (and `command`), so ten
   * stores still open at most this many connections; further statements wait for a free slot. The timeout starts once a
   * statement has a slot. When omitted, `OMEGA_PGVECTOR_MAX_CONNECTIONS` is read, then the default applies. With
   * `OMEGA_PGVECTOR_BRIDGE=tcp` and a TCP connection URL, it is instead the size of this bridge's own TCP connection pool.
   *
   * @default 4
   */
  readonly maxConnections?: number;
}

/**
 * Wrap `value` in a dollar-quoted literal using a tag that does not occur inside it.
 *
 * Throws rather than returning a tag that collides. A silently-colliding tag is an injection; a throw
 * is a bug report. The search is bounded and terminates: each candidate tag is longer than the last,
 * and a payload can only contain finitely many of them.
 */
export function dollarQuote(value: string): string {
  let tag = "omegapg";
  for (let i = 0; i < 64 && value.includes(`$${tag}$`); i += 1) {
    tag = `omegapg${i}x`;
  }
  if (value.includes(`$${tag}$`)) {
    throw new Error("memory-pgvector: could not find a dollar-quote tag absent from the payload");
  }
  return `$${tag}$${value}$${tag}$`;
}

/**
 * Substitute the `:payload` token with a dollar-quoted string literal — UNCAST.
 *
 * The cast is the call site's to choose, and the choice is load-bearing rather than stylistic:
 * `jsonb` is a normalised binary format that REORDERS OBJECT KEYS (by length, then bytes) and `json`
 * preserves the document's text verbatim. A record stored through `jsonb` comes back semantically
 * equal and textually different, which is invisible until something compares serialized output — and
 * the equivalence bar for this backend is exactly such a comparison. Emitting a fixed `::jsonb` here
 * would have silently decided that for every caller.
 */
export function bindPayload(sql: string, payload: unknown): string {
  if (!sql.includes(":payload")) {
    return sql;
  }
  const literal = dollarQuote(JSON.stringify(payload ?? null));
  return sql.split(":payload").join(literal);
}

const sessionPerQueryClients = new WeakSet<PgVectorQueryClient>();

/** @internal True only when a bridge spawns a fresh subprocess session per query. */
export function isSessionPerQueryClient(client: PgVectorQueryClient): boolean {
  return sessionPerQueryClients.has(client);
}

/**
 * A client that shells out to `psql`, feeding the statement through STDIN.
 *
 * `-X` ignores `~/.psqlrc` (a user's `\timing` would corrupt the output), `-q` suppresses notices,
 * `-t -A` give bare unaligned values so stdout is exactly the JSON the statement selected, and
 * `ON_ERROR_STOP=1` makes a failed statement a non-zero exit instead of a silent empty read — the
 * failure mode that would otherwise look like an empty memory store.
 *
 * ## Why stdin and not `-c`
 *
 * `-c` puts the whole statement in `argv`, and `argv` has a hard kernel limit. Writing 300 records'
 * worth of 64-dimension float64 vectors produced a ~390 KB statement and the exec failed outright
 * with `argument list too long` — at 300 records, on a toy vector width, which is nothing. A backend
 * whose write path collapses at a corpus size this small is not a backend, and the limit is the
 * transport's, not Postgres's. stdin has no such ceiling.
 */
export function createPsqlBridge(options: PsqlBridgeOptions = {}): PgVectorQueryClient {
  const explicitCommand = ownField(options, "command");
  const command = explicitCommand ?? "psql";
  const prefix = [...(ownField(options, "commandArgs") ?? [])];
  const timeout = ownField(options, "timeoutMs") ?? 30_000;
  const maxConnections = resolveMaxConnections(ownField(options, "maxConnections"));
  const connectionString = ownField(options, "connectionString");
  const useTcpPool = typeof process !== "undefined" && process.env["OMEGA_PGVECTOR_BRIDGE"] === "tcp";

  // Opt-in (`OMEGA_PGVECTOR_BRIDGE=tcp`): the built-in bounded TCP wire connection pool for standard TCP
  // PostgreSQL URLs when the caller did not request a custom wrapper command. It keeps one pooled backend
  // connection per slot instead of one `psql` process per statement, but it does not read libpq settings
  // (`.pgpass`, `sslrootcert`, `PGSSLMODE`, service files), so the `psql` bridge stays the default.
  if (useTcpPool && explicitCommand === undefined && prefix.length === 0 && connectionString !== undefined) {
    const parsedTcp = parsePostgresTcpUrl(connectionString);
    if (parsedTcp !== undefined) {
      const pool = new PgVectorTcpConnectionPool(parsedTcp, {
        connectionString,
        maxConnections,
        timeoutMs: timeout
      });
      return {
        async query(sql: string, payload?: unknown): Promise<unknown> {
          const statement = bindPayload(sql, payload);
          const stdout = await pool.execute(statement);
          return parsePsqlJson(stdout);
        },
        close(): void {
          pool.close();
        }
      };
    }
  }

  // Default: the `psql` subprocess bridge, capped per process and connection string by the connection gate
  // (also used for custom wrappers such as `docker exec`, Unix sockets, and ambient PG* env vars without a TCP URL).
  // The connection string's password is lifted out of argv (which any local user can read, and which a
  // failed spawn copies into its error) and handed to psql as `PGPASSWORD`. That needs psql to BE the
  // spawned process: behind a `commandArgs` wrapper (`docker exec -i <ctr> psql`) our environment does
  // not reach it, so the string is passed verbatim, password included, exactly as before. A wrapper
  // user keeps the password out of argv by supplying it inside the wrapper (`-e PGPASSWORD`, `.pgpass`).
  const split: { readonly connection: string | undefined; readonly password?: string } =
    connectionString !== undefined && prefix.length === 0
      ? splitPostgresConnectionPassword(connectionString)
      : { connection: connectionString };
  const env = ownField(split, "password") !== undefined ? { ...process.env, PGPASSWORD: ownField(split, "password")! } : undefined;
  const gate = connectionGate(JSON.stringify([command, prefix, connectionString ?? null]));
  const client: PgVectorQueryClient = {
    async query(sql: string, payload?: unknown): Promise<unknown> {
      const args = [
        ...prefix,
        "-X",
        "-q",
        "-t",
        "-A",
        "-v",
        "ON_ERROR_STOP=1",
        ...(split.connection !== undefined ? [split.connection] : [])
      ];
      const statement = bindPayload(sql, payload);
      const stdout = await gate.run(maxConnections, () => runPsqlRetryingRefusals(command, args, statement, timeout, env)).catch((error: unknown) => {
        // The default program is not installed. A bare `spawn psql ENOENT` names neither the fix nor
        // the way around it; a `command` the caller chose keeps its own spawn error.
        if (explicitCommand === undefined && (error as NodeJS.ErrnoException).code === "ENOENT") {
          throw new Error(
            "memory-pgvector: psql was not found on PATH. Install the PostgreSQL client (psql), or pass `client` to use your own connection.",
            { cause: error }
          );
        }
        throw error;
      });
      return parsePsqlJson(stdout);
    }
  };
  sessionPerQueryClients.add(client);
  return client;
}

function runPsql(
  command: string,
  args: readonly string[],
  statement: string,
  timeoutMs: number,
  env?: NodeJS.ProcessEnv
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const child = spawn(command, [...args], { stdio: ["pipe", "pipe", "pipe"], ...(env !== undefined ? { env } : {}) });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill("SIGKILL");
        reject(new Error(`memory-pgvector: psql timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(error);
      }
    });
    child.on("close", (code) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (code === 0) {
        resolve(stdout);
        return;
      }
      // The statement is NOT included in the message. A failing write carries record content, and an
      // error string is the one place that content reliably reaches a log.
      reject(new Error(`memory-pgvector: psql exited ${code}: ${stderr.trim().slice(0, 400)}`));
    });
    child.stdin.on("error", () => {
      /* the close handler reports the real failure */
    });
    child.stdin.end(statement);
  });
}

/** The default for `PsqlBridgeOptions.maxConnections`. */
const DEFAULT_PSQL_BRIDGE_MAX_CONNECTIONS = 4;
const MAX_CONNECTIONS_CEILING = 128;

function resolveMaxConnections(configured: number | undefined): number {
  const fromEnv = process.env.OMEGA_PGVECTOR_MAX_CONNECTIONS;
  const value = configured ?? (fromEnv !== undefined && fromEnv.trim() !== "" ? Number(fromEnv) : DEFAULT_PSQL_BRIDGE_MAX_CONNECTIONS);
  if (!Number.isInteger(value) || value < 1 || value > MAX_CONNECTIONS_CEILING) {
    const source = configured !== undefined ? "psql.maxConnections" : "OMEGA_PGVECTOR_MAX_CONNECTIONS";
    throw new Error(`memory-pgvector: ${source} must be an integer from 1 to ${MAX_CONNECTIONS_CEILING}, got ${String(configured ?? fromEnv)}`);
  }
  return value;
}

/**
 * Counts the `psql` processes running for one connection string in this process, so concurrent agents queue for a
 * connection instead of each opening one until Postgres refuses ("sorry, too many clients already").
 * Each caller passes its own cap: it runs only while fewer than that many are active, so the active count
 * never exceeds the largest cap any bridge on the target asked for. Waiters are served in arrival order.
 */
interface ConnectionGate {
  run<T>(limit: number, task: () => Promise<T>): Promise<T>;
}

const connectionGates = new Map<string, ConnectionGate>();

function connectionGate(key: string): ConnectionGate {
  const existing = connectionGates.get(key);
  if (existing !== undefined) {
    return existing;
  }
  let active = 0;
  const waiters: { readonly limit: number; readonly start: () => void }[] = [];
  const drain = (): void => {
    // Strictly first come, first served: a waiter with a lower cap is never overtaken by later ones.
    while (waiters.length > 0 && active < waiters[0]!.limit) {
      active += 1;
      waiters.shift()!.start();
    }
  };
  const gate: ConnectionGate = {
    async run<T>(limit: number, task: () => Promise<T>): Promise<T> {
      if (active < limit && waiters.length === 0) {
        active += 1;
      } else {
        await new Promise<void>((start) => {
          waiters.push({ limit, start });
        });
      }
      try {
        return await task();
      } finally {
        active -= 1;
        drain();
      }
    }
  };
  connectionGates.set(key, gate);
  return gate;
}

/**
 * The server, or a pooler in front of it, refused the connection because it is full (Postgres SQLSTATE 53300 and
 * its per-role and per-database forms; Supavisor's and PgBouncer's client limits). psql reports a failed
 * connection with exit code 2, and a failed statement with 3, so no statement ran and sending it again cannot
 * apply it twice.
 */
function isConnectionRefusal(error: unknown): boolean {
  const message = error instanceof Error ? error.message : "";
  return (
    message.startsWith("memory-pgvector: psql exited 2:") &&
    /too many clients already|remaining connection slots are reserved|too many connections for (role|database)|max client connections reached|max clients reached|no more connections allowed/i.test(message)
  );
}

/**
 * Run the statement, and when the server refuses the connection because it is full, wait and try again until
 * `timeoutMs` has passed since the first attempt. Each attempt keeps the full statement timeout. Any other
 * failure, including a timeout, is reported at once.
 */
async function runPsqlRetryingRefusals(
  command: string,
  args: readonly string[],
  statement: string,
  timeoutMs: number,
  env?: NodeJS.ProcessEnv
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await runPsql(command, args, statement, timeoutMs, env);
    } catch (error) {
      const backoff = Math.min(1_000, 25 * 2 ** attempt) * (0.5 + Math.random() / 2);
      if (!isConnectionRefusal(error) || Date.now() + backoff >= deadline) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, backoff));
    }
  }
}

/**
 * Read the JSON a statement selected out of psql's stdout.
 *
 * A statement that selected nothing prints nothing, which is `undefined` and not an error. Anything
 * that is not parseable JSON is `undefined` as well — DDL prints `CREATE TABLE`, and a bridge that
 * threw on that would make schema setup impossible to express. A genuine SQL failure does not reach
 * here at all: `ON_ERROR_STOP=1` makes it a non-zero exit, so it surfaces as a thrown error rather
 * than as an empty read.
 */
export function parsePsqlJson(stdout: string): unknown {
  const text = stdout.trim();
  if (text.length === 0) {
    return undefined;
  }
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
import { ownField } from "../internal/own-fields.js";
