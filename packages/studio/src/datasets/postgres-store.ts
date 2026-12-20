// Shared datasets for `omega serve --run-store-url`: one Postgres row per (scope, name), with current rows and immutable
// version snapshots in the protocol's JSON shape. Every mutation takes a transaction-local advisory lock, so replicas
// cannot lose a read-modify-write update. The URL and its credentials never enter a dataset response.

import { createId } from "@omega/core";
import {
  formatStudioDatasetVersion,
  parseStudioDatasetRow,
  parseStudioDatasetVersion,
  StudioProtocolError,
  STUDIO_DATASET_NAME_PATTERN,
  STUDIO_DATASET_ROW_LIMIT,
  STUDIO_DATASETS_PROTOCOL,
  type JsonValue,
  type StudioDataset,
  type StudioDatasetList,
  type StudioDatasetRow,
  type StudioDatasetVersion,
  type StudioDatasetVersionList,
  type StudioDatasetVersionOperation,
  type StudioDatasetVersionSummary,
} from "@omega/studio-protocol";
import {
  query,
  transaction,
  type PostgresPool,
  type Transact,
} from "../runs/postgres-connection.js";
import { datasetScopeKey, type StudioDatasetScope } from "./scope.js";
import type {
  StudioDatasetAccess,
  StudioDatasetRowChange,
  StudioDatasetRowInput,
  StudioDatasetStore,
} from "./store.js";

interface VersionRecord {
  readonly version: number;
  readonly createdAt: string;
  readonly operation: StudioDatasetVersionOperation;
  readonly rows: readonly StudioDatasetRow[];
}
interface DatasetRecord {
  readonly scopeKey: string;
  readonly name: string;
  readonly rows: StudioDatasetRow[] | null;
  readonly versions: VersionRecord[];
  readonly updatedAt: string;
}

const NAME_REFUSED =
  "A dataset name is 1 to 64 of A-Z a-z 0-9 _ - and starts with a letter or digit.";
const assertName = (name: string): void => {
  if (typeof name !== "string" || !STUDIO_DATASET_NAME_PATTERN.test(name))
    throw new StudioProtocolError("invalid_request", NAME_REFUSED, 400);
};
const notFound = (name: string) =>
  new StudioProtocolError("dataset_not_found", `No dataset is named ${JSON.stringify(name)}`, 404, {
    dataset: name,
  });
const rowNotFound = (name: string, rowId: string) =>
  new StudioProtocolError(
    "dataset_not_found",
    `Dataset ${name} has no row ${JSON.stringify(rowId)}`,
    404,
    { dataset: name, rowId },
  );
const versionNotFound = (name: string, version: number) =>
  new StudioProtocolError("version_not_found", `Dataset ${name} has no version v${version}`, 404, {
    dataset: name,
    version,
  });
const own = (value: unknown, key: string): unknown =>
  value !== null && typeof value === "object" && Object.hasOwn(value, key)
    ? (value as Record<string, unknown>)[key]
    : undefined;

const stampCovers = (stamp: StudioDatasetScope, scope: StudioDatasetScope): boolean =>
  scope === undefined ||
  Object.entries(scope).every(
    ([key, value]) => stamp !== undefined && Object.hasOwn(stamp, key) && stamp[key] === value,
  );
const ownAccess = (access: StudioDatasetAccess, field: "scope" | "stamp"): StudioDatasetScope =>
  Object.hasOwn(access, field) ? access[field] : undefined;

function writeKey(access: StudioDatasetAccess): string {
  const scope = ownAccess(access, "scope"),
    stamp = ownAccess(access, "stamp");
  const scoped = scope !== undefined && Object.keys(scope).length > 0;
  if (scoped && !stampCovers(stamp, scope)) {
    throw new StudioProtocolError(
      "invalid_request",
      "A scoped caller's new dataset must be stamped for its scope; nothing was written.",
      403,
    );
  }
  return datasetScopeKey(scoped ? scope : stamp);
}

function rowsOf(value: unknown, name: string): StudioDatasetRow[] {
  if (!Array.isArray(value)) throw new Error("The shared dataset row payload is invalid.");
  return value.map((row, index) => parseStudioDatasetRow(row, index + 1, name));
}
function versionsOf(value: unknown, name: string): VersionRecord[] {
  if (!Array.isArray(value)) throw new Error("The shared dataset version payload is invalid.");
  return value.map((item) => {
    if (item === null || typeof item !== "object")
      throw new Error("The shared dataset version payload is invalid.");
    const version = own(item, "version"),
      createdAt = own(item, "createdAt"),
      operation = own(item, "operation");
    if (
      !Number.isSafeInteger(version) ||
      Number(version) < 1 ||
      typeof createdAt !== "string" ||
      !["add", "import", "update", "delete", "snapshot"].includes(String(operation))
    ) {
      throw new Error("The shared dataset version payload is invalid.");
    }
    return {
      version: Number(version),
      createdAt,
      operation: operation as StudioDatasetVersionOperation,
      rows: rowsOf(own(item, "rows"), name),
    };
  });
}

function recordOf(row: Record<string, unknown>, name: string): DatasetRecord {
  const rowsJson = row.rows_json;
  return {
    scopeKey: String(row.scope_key),
    name: String(row.name),
    rows: rowsJson === null ? null : rowsOf(JSON.parse(String(rowsJson)), name),
    versions: versionsOf(JSON.parse(String(row.versions_json)), name),
    updatedAt: String(row.updated_at),
  };
}
function summaryOf(record: DatasetRecord): StudioDatasetVersionSummary[] {
  return record.versions.map((version) => ({
    version: version.version,
    label: formatStudioDatasetVersion(version.version),
    createdAt: version.createdAt,
    rows: version.rows.length,
    operation: version.operation,
  }));
}
function publicVersion(name: string, version: VersionRecord): StudioDatasetVersion {
  return {
    protocol: STUDIO_DATASETS_PROTOCOL,
    dataset: name,
    version: version.version,
    label: formatStudioDatasetVersion(version.version),
    createdAt: version.createdAt,
    operation: version.operation,
    rows: version.rows,
  };
}
function entriesOf(rows: readonly StudioDatasetRow[]): string[] {
  const entries = new Set<string>();
  for (const row of rows)
    if (
      row.source?.entryId !== null &&
      row.source?.entryId !== undefined &&
      row.source.entryId !== ""
    )
      entries.add(row.source.entryId);
  return [...entries];
}
function newRow(row: StudioDatasetRowInput, at: string): StudioDatasetRow {
  return {
    id: createId("row"),
    input: row.input,
    output: row.output,
    source: row.source,
    createdAt: at,
    ...(row.split === undefined ? {} : { split: row.split }),
  };
}
function nextVersion(
  record: DatasetRecord,
  rows: readonly StudioDatasetRow[],
  operation: StudioDatasetVersionOperation,
  at: string,
): DatasetRecord {
  const version = (record.versions.at(-1)?.version ?? 0) + 1;
  return {
    ...record,
    rows: [...rows],
    versions: [...record.versions, { version, createdAt: at, operation, rows: [...rows] }],
    updatedAt: at,
  };
}
function emptyRecord(scopeKey: string, name: string, now: string): DatasetRecord {
  return { scopeKey, name, rows: [], versions: [], updatedAt: now };
}

export class PostgresStudioDatasets implements StudioDatasetStore {
  readonly location = "postgres";
  constructor(private readonly pool: PostgresPool) {}

  private async readPool(scopeKey: string, name: string): Promise<DatasetRecord | undefined> {
    const result = await query(
      this.pool,
      "read a shared dataset",
      "SELECT scope_key, name, rows_json, versions_json, updated_at FROM studio_datasets WHERE scope_key = $1 AND name = $2",
      [scopeKey, name],
    );
    const row = result.rows[0];
    return row === undefined ? undefined : recordOf(row, name);
  }

  private async readTransaction(
    sql: Transact,
    scopeKey: string,
    name: string,
  ): Promise<DatasetRecord | undefined> {
    const result = await sql(
      "SELECT scope_key, name, rows_json, versions_json, updated_at FROM studio_datasets WHERE scope_key = $1 AND name = $2",
      [scopeKey, name],
    );
    const row = result.rows[0];
    return row === undefined ? undefined : recordOf(row, name);
  }

  private async lock(sql: Transact, scopeKey: string, name: string): Promise<void> {
    await sql("SELECT pg_advisory_xact_lock(hashtext($1))", [
      `omega-studio-dataset:${scopeKey}:${name}`,
    ]);
  }

  private async save(sql: Transact, record: DatasetRecord): Promise<void> {
    await sql(
      `INSERT INTO studio_datasets (scope_key, name, rows_json, versions_json, updated_at) VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (scope_key, name) DO UPDATE SET rows_json = EXCLUDED.rows_json, versions_json = EXCLUDED.versions_json, updated_at = EXCLUDED.updated_at`,
      [
        record.scopeKey,
        record.name,
        record.rows === null ? null : JSON.stringify(record.rows),
        JSON.stringify(record.versions),
        record.updatedAt,
      ],
    );
  }

  async list(scope?: StudioDatasetScope): Promise<StudioDatasetList> {
    const key = datasetScopeKey(scope);
    const result = await query(
      this.pool,
      "list shared datasets",
      "SELECT name, rows_json, updated_at FROM studio_datasets WHERE scope_key = $1 AND rows_json IS NOT NULL ORDER BY name",
      [key],
    );
    const datasets = result.rows.map((row) => {
      const rows = rowsOf(JSON.parse(String(row.rows_json)), String(row.name));
      return {
        name: String(row.name),
        rows: rows.length,
        updatedAt: String(row.updated_at),
        entries: entriesOf(rows),
      };
    });
    return { protocol: STUDIO_DATASETS_PROTOCOL, location: this.location, datasets };
  }

  async get(name: string, scope?: StudioDatasetScope): Promise<StudioDataset> {
    assertName(name);
    const record = await this.readPool(datasetScopeKey(scope), name);
    if (record?.rows === null || record === undefined) throw notFound(name);
    return { protocol: STUDIO_DATASETS_PROTOCOL, name, location: this.location, rows: record.rows };
  }

  async getWithVersion(
    name: string,
    scope?: StudioDatasetScope,
  ): Promise<{ readonly dataset: StudioDataset; readonly version: number }> {
    assertName(name);
    const key = datasetScopeKey(scope);
    return transaction(this.pool, "read a shared dataset with its version", async (sql) => {
      await this.lock(sql, key, name);
      const current = await this.readTransaction(sql, key, name);
      if (current === undefined || current.rows === null) throw notFound(name);
      const now = current.updatedAt || new Date().toISOString();
      const record =
        current.versions.length === 0
          ? nextVersion(current, current.rows, "snapshot", now)
          : current;
      if (record !== current) await this.save(sql, record);
      return {
        dataset: {
          protocol: STUDIO_DATASETS_PROTOCOL,
          name,
          location: this.location,
          rows: record.rows!,
        },
        version: record.versions.at(-1)!.version,
      };
    });
  }

  async listVersions(name: string, scope?: StudioDatasetScope): Promise<StudioDatasetVersionList> {
    assertName(name);
    const key = datasetScopeKey(scope);
    return transaction(this.pool, "list shared dataset versions", async (sql) => {
      await this.lock(sql, key, name);
      const current = await this.readTransaction(sql, key, name);
      if (current === undefined) throw notFound(name);
      const record =
        current.rows === null || current.versions.length > 0
          ? current
          : nextVersion(current, current.rows, "snapshot", current.updatedAt);
      if (record !== current) await this.save(sql, record);
      return {
        protocol: STUDIO_DATASETS_PROTOCOL,
        dataset: name,
        currentVersion: record.versions.at(-1)?.version ?? 0,
        versions: summaryOf(record),
      };
    });
  }

  async getVersion(
    name: string,
    version: number | string,
    scope?: StudioDatasetScope,
  ): Promise<StudioDatasetVersion> {
    assertName(name);
    const parsed = parseStudioDatasetVersion(version, "version"),
      record = await this.readPool(datasetScopeKey(scope), name);
    if (record === undefined) throw notFound(name);
    if (record.rows !== null && record.versions.length === 0) {
      await this.getWithVersion(name, scope);
      return await this.getVersion(name, parsed, scope);
    }
    const found = record.versions.find((item) => item.version === parsed);
    if (found === undefined) throw versionNotFound(name, parsed);
    return publicVersion(name, found);
  }

  async rows(name: string, scope?: StudioDatasetScope): Promise<StudioDatasetRow[]> {
    return (await this.get(name, scope)).rows.slice();
  }

  async add(
    name: string,
    row: StudioDatasetRowInput,
    at: string,
    access: StudioDatasetAccess = {},
  ): Promise<{ readonly row: StudioDatasetRow; readonly rows: number }> {
    assertName(name);
    const key = writeKey(access);
    return transaction(this.pool, "add a shared dataset row", async (sql) => {
      await this.lock(sql, key, name);
      const current = (await this.readTransaction(sql, key, name)) ?? emptyRecord(key, name, at);
      const existing = current.rows ?? [];
      if (existing.length >= STUDIO_DATASET_ROW_LIMIT)
        throw new StudioProtocolError(
          "invalid_dataset",
          `${name} already holds ${STUDIO_DATASET_ROW_LIMIT} rows, the most a dataset may`,
          409,
          { dataset: name },
        );
      const added = newRow(row, at);
      const baseline =
        current.rows !== null && current.versions.length === 0
          ? nextVersion(current, existing, "snapshot", current.updatedAt)
          : current;
      const next = nextVersion(baseline, [...existing, added], "add", at);
      await this.save(sql, next);
      return { row: added, rows: existing.length + 1 };
    });
  }

  async addMany(
    name: string,
    rows: readonly StudioDatasetRowInput[],
    at: string,
    access: StudioDatasetAccess = {},
    beforeAppend?: () => void,
  ): Promise<{ readonly added: readonly StudioDatasetRow[]; readonly rows: number }> {
    assertName(name);
    const key = writeKey(access);
    return transaction(this.pool, "add shared dataset rows", async (sql) => {
      await this.lock(sql, key, name);
      const current = (await this.readTransaction(sql, key, name)) ?? emptyRecord(key, name, at),
        existing = current.rows ?? [];
      if (existing.length + rows.length > STUDIO_DATASET_ROW_LIMIT)
        throw new StudioProtocolError(
          "invalid_dataset",
          `${name} holds ${existing.length} rows and ${rows.length} more would pass ${STUDIO_DATASET_ROW_LIMIT}, the most a dataset may hold; nothing was added`,
          409,
          { dataset: name },
        );
      const added = rows.map((row) => newRow(row, at));
      beforeAppend?.();
      const baseline =
        current.rows !== null && current.versions.length === 0
          ? nextVersion(current, existing, "snapshot", current.updatedAt)
          : current;
      await this.save(sql, nextVersion(baseline, [...existing, ...added], "import", at));
      return { added, rows: existing.length + added.length };
    });
  }

  async delete(name: string, rowId: string, scope?: StudioDatasetScope): Promise<number> {
    assertName(name);
    const key = datasetScopeKey(scope);
    return transaction(this.pool, "delete a shared dataset row", async (sql) => {
      await this.lock(sql, key, name);
      const current = await this.readTransaction(sql, key, name);
      if (current === undefined || current.rows === null) throw notFound(name);
      const kept = current.rows.filter((row) => row.id !== rowId);
      if (kept.length === current.rows.length) throw rowNotFound(name, rowId);
      const baseline =
        current.versions.length === 0
          ? nextVersion(current, current.rows, "snapshot", current.updatedAt)
          : current;
      await this.save(sql, nextVersion(baseline, kept, "delete", new Date().toISOString()));
      return kept.length;
    });
  }

  async update(
    name: string,
    rowId: string,
    change: StudioDatasetRowChange,
    scope?: StudioDatasetScope,
  ): Promise<{ readonly row: StudioDatasetRow; readonly rows: number }> {
    assertName(name);
    const key = datasetScopeKey(scope);
    return transaction(this.pool, "update a shared dataset row", async (sql) => {
      await this.lock(sql, key, name);
      const current = await this.readTransaction(sql, key, name);
      if (current === undefined || current.rows === null) throw notFound(name);
      const index = current.rows.findIndex((row) => row.id === rowId);
      if (index < 0) throw rowNotFound(name, rowId);
      const row: StudioDatasetRow = {
        ...current.rows[index]!,
        ...(Object.hasOwn(change, "input") ? { input: change.input! } : {}),
        ...(Object.hasOwn(change, "output") ? { output: change.output ?? null } : {}),
      };
      if (Object.hasOwn(change, "split")) {
        if (change.split === null || change.split === undefined)
          delete (row as { split?: string }).split;
        else (row as { split?: string }).split = change.split;
      }
      const rows = [...current.rows];
      rows[index] = row;
      const baseline =
        current.versions.length === 0
          ? nextVersion(current, current.rows, "snapshot", current.updatedAt)
          : current;
      await this.save(sql, nextVersion(baseline, rows, "update", new Date().toISOString()));
      return { row, rows: rows.length };
    });
  }

  async rowIds(name: string, scope?: StudioDatasetScope): Promise<ReadonlySet<string>> {
    return new Set((await this.rows(name, scope)).map((row) => row.id));
  }

  async removeWithIds(
    name: string,
    scope?: StudioDatasetScope,
    options?: { readonly retainVersions?: ReadonlySet<number> },
  ): Promise<{ readonly rows: number; readonly rowIds: ReadonlySet<string> }> {
    assertName(name);
    const key = datasetScopeKey(scope);
    return transaction(this.pool, "remove a shared dataset", async (sql) => {
      await this.lock(sql, key, name);
      const current = await this.readTransaction(sql, key, name);
      if (current === undefined || current.rows === null) throw notFound(name);
      const ids = new Set(current.rows.map((row) => row.id));
      const retain = options?.retainVersions;
      if (retain !== undefined && retain.size > 0) {
        const kept = current.versions.filter((version) => retain.has(version.version));
        await this.save(sql, {
          ...current,
          rows: null,
          versions: kept,
          updatedAt: new Date().toISOString(),
        });
      } else {
        await sql("DELETE FROM studio_datasets WHERE scope_key = $1 AND name = $2", [key, name]);
      }
      return { rows: current.rows.length, rowIds: ids };
    });
  }
}
