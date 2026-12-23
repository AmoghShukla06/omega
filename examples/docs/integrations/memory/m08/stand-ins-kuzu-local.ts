// Test plumbing for the Kuzu Local page, never shown on a page: an in-process stand-in for the slice
// of the `kuzu` npm package that KuzuLocalMemoryStore uses: `new Database(path, ...)`,
// `new Connection(database)`, `query`, `prepare`, `execute` and `getAll`. It evaluates only the
// Cypher shapes the store writes (CREATE NODE TABLE, MERGE with ON CREATE / ON MATCH SET, and MATCH
// with a key, a WHERE of `=` / `IN` terms, RETURN with count and max, ORDER BY, DELETE). Anything
// else is a parser error, a missing table is a binder error, and `query` refuses a statement with
// parameters, as the engine does. It records what it was asked so tests can check what options did.
// It is not Kuzu: the store's conformance suite runs against the real package by hand.
import { resolve } from "node:path";

type Row = Record<string, unknown>;

interface Table {
  readonly columns: readonly string[];
  readonly key: string;
  readonly rows: Map<unknown, Row>;
}

/** Databases by the file they name, so a relative path and its full path find the same one, as they do on disk. */
class DatabaseFiles extends Map<string, Map<string, Table>> {
  override get(path: string): Map<string, Table> | undefined {
    return super.get(resolve(path));
  }
  override set(path: string, tables: Map<string, Table>): this {
    return super.set(resolve(path), tables);
  }
}

/** Every database opened in this process, by path; a second Database on the same path sees it. */
export const databases = new DatabaseFiles();
/** The arguments of every `new Database(...)`, in order. */
export const opened: {
  path: string;
  bufferManagerSize: number | undefined;
  enableCompression: boolean | undefined;
  readOnly: boolean | undefined;
  maxDBSize: number | undefined;
}[] = [];
/** Every connection opened, in order. */
export const connections: Connection[] = [];
/** Every Database object constructed, in order, so tests can check which were closed. */
export const databaseObjects: Database[] = [];
/** Every query result handed out, in order, so tests can check that each was closed. */
export const results: QueryResult[] = [];
/** Every statement any connection ran, in order. */
export const statements: string[] = [];

export class Database {
  readonly path: string;
  readonly tables: Map<string, Table>;

  constructor(path: string, bufferManagerSize?: number, enableCompression?: boolean, readOnly?: boolean, maxDBSize?: number) {
    opened.push({ path, bufferManagerSize, enableCompression, readOnly, maxDBSize });
    let tables = databases.get(path);
    if (tables === undefined) {
      tables = new Map();
      databases.set(path, tables);
    }
    this.path = path;
    this.tables = tables;
    databaseObjects.push(this);
  }

  closed = false;
  async close(): Promise<void> {
    this.closed = true;
  }
}

class QueryResult {
  closed = false;
  constructor(private readonly rows: Row[]) {
    results.push(this);
  }
  async getAll(): Promise<Row[]> {
    if (this.closed) throw new Error("Query result is closed.");
    return this.rows.map((row) => ({ ...row }));
  }
  close(): void {
    this.closed = true;
  }
}

interface Column {
  readonly alias: string;
  readonly each?: (row: Row) => unknown;
  readonly all?: (rows: Row[]) => unknown;
}

interface Prepared {
  readonly statement: string;
}

export class Connection {
  closed = false;
  private readonly database: Database;

  constructor(database: Database) {
    this.database = database;
    connections.push(this);
  }

  async query(statement: string): Promise<QueryResult> {
    if (statement.includes("$")) throw new Error("Runtime exception: a statement with parameters must be prepared");
    return new QueryResult(this.run(statement, {}));
  }

  async prepare(statement: string): Promise<Prepared> {
    return { statement };
  }

  async execute(prepared: Prepared, params: Record<string, unknown>): Promise<QueryResult> {
    return new QueryResult(this.run(prepared.statement, params));
  }

  close(): void {
    this.closed = true;
  }

  private table(name: string): Table {
    const found = this.database.tables.get(name);
    if (found === undefined) throw new Error(`Binder exception: Table ${name} does not exist.`);
    return found;
  }

  private run(statement: string, params: Record<string, unknown>): Row[] {
    if (this.closed) throw new Error("Connection is closed.");
    statements.push(statement);
    const param = (name: string) => {
      if (!(name in params)) throw new Error(`Runtime exception: Parameter ${name} not found.`);
      return params[name];
    };
    let m: RegExpExecArray | null;
    if ((m = /^CREATE NODE TABLE IF NOT EXISTS (\w+)\((.+), PRIMARY KEY\((\w+)\)\)$/.exec(statement))) {
      const columns = m[2]!.split(", ").map((column) => column.split(" ")[0]!);
      if (!this.database.tables.has(m[1]!)) this.database.tables.set(m[1]!, { columns, key: m[3]!, rows: new Map() });
      return [];
    }
    if ((m = /^MERGE \((\w+):(\w+) \{(\w+): \$(\w+)\}\) ON CREATE SET (.+) ON MATCH SET (.+)$/.exec(statement))) {
      const table = this.table(m[2]!);
      if (m[3] !== table.key) throw new Error(`stand-in: MERGE on ${m[3]} is not the primary key`);
      const key = param(m[4]!);
      const assign = (row: Row, list: string) => {
        for (const part of list.split(", ")) {
          const set = /^(\w+)\.(\w+) = \$(\w+)$/.exec(part);
          if (set === null || set[1] !== m![1]) throw new Error(`Parser exception: stand-in does not understand ${part}`);
          if (!table.columns.includes(set[2]!)) throw new Error(`Binder exception: Cannot find property ${set[2]}.`);
          row[set[2]!] = param(set[3]!);
        }
      };
      const existing = table.rows.get(key);
      if (existing !== undefined) {
        assign(existing, m[6]!);
      } else {
        const row: Row = { [table.key]: key };
        assign(row, m[5]!);
        table.rows.set(key, row);
      }
      return [];
    }
    m = /^MATCH \((\w+):(\w+)(?: \{(\w+): \$(\w+)\})?\)(?: WHERE (.+?))? (?:RETURN (.+?)(?: ORDER BY (.+))?|DELETE (\w+))$/.exec(statement);
    if (m === null) throw new Error(`Parser exception: stand-in does not understand ${statement}`);
    const [, variable, tableName, keyProperty, keyParam, where, projection, orderBy, deleted] = m;
    const table = this.table(tableName!);
    const terms: ((row: Row) => boolean)[] = [];
    if (keyProperty !== undefined) {
      const value = param(keyParam!);
      terms.push((row) => row[keyProperty] === value);
    }
    for (const clause of where?.split(" AND ") ?? []) {
      const equal = /^(\w+)\.(\w+) = \$(\w+)$/.exec(clause);
      const within = /^(\w+)\.(\w+) IN \$(\w+)$/.exec(clause);
      if (equal !== null && equal[1] === variable) {
        const value = param(equal[3]!);
        terms.push((row) => row[equal[2]!] === value);
      } else if (within !== null && within[1] === variable) {
        const values = param(within[3]!) as unknown[];
        terms.push((row) => values.includes(row[within[2]!]));
      } else {
        throw new Error(`Parser exception: stand-in does not understand ${clause}`);
      }
    }
    const matched = [...table.rows.values()].filter((row) => terms.every((term) => term(row)));
    if (deleted !== undefined) {
      for (const row of matched) table.rows.delete(row[table.key]);
      return [];
    }
    if (orderBy !== undefined) {
      const keys = orderBy.split(", ").map((part) => /^(\w+)\.(\w+) (ASC|DESC)$/.exec(part)!);
      matched.sort((a, b) => {
        for (const [, , property, direction] of keys) {
          const left = a[property!] as string | number;
          const right = b[property!] as string | number;
          if (left !== right) return (left < right ? -1 : 1) * (direction === "ASC" ? 1 : -1);
        }
        return 0;
      });
    }
    const columns = projection!.split(", ").map((part): Column => {
      const field = /^(\w+)\.(\w+) AS (\w+)$/.exec(part);
      if (field !== null) return { alias: field[3]!, each: (row) => row[field[2]!] };
      const count = /^count\((\w+)\) AS (\w+)$/.exec(part);
      if (count !== null) return { alias: count[2]!, all: (rows) => rows.length };
      const max = /^max\((\w+)\.(\w+)\) AS (\w+)$/.exec(part);
      if (max !== null) {
        return { alias: max[3]!, all: (rows) => (rows.length === 0 ? null : Math.max(...rows.map((row) => Number(row[max[2]!])))) };
      }
      throw new Error(`Parser exception: stand-in does not understand ${part}`);
    });
    if (columns.every((column) => column.all !== undefined)) {
      return [Object.fromEntries(columns.map((column) => [column.alias, column.all!(matched)]))];
    }
    if (columns.some((column) => column.each === undefined)) throw new Error("stand-in: mixed aggregate and row projections");
    return matched.map((row) => Object.fromEntries(columns.map((column) => [column.alias, column.each!(row)])));
  }
}
