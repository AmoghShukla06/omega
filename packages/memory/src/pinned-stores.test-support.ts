/**
 * The memory stores that keep a file outside a record store's root, behind one shape, for the tests that put another directory at a store's path.
 * Every `open` imports the module anew, so a test that resets the modules gets fresh ones. Synthetic values only.
 */
import { existsSync, lstatSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export interface OpenedStore {
  write(text: string): Promise<unknown>;
  /** Everything the store returns, as one string. */
  read(): Promise<string>;
}
export interface PinnedStoreCase {
  readonly name: string;
  /** Whether a file name is the one the store saves its data in. */
  readonly isData: (file: string) => boolean;
  open(directory: string): Promise<OpenedStore>;
}

const AT = "2026-01-01T00:00:00.000Z";
const ids = (...names: readonly string[]): Record<string, string> =>
  Object.fromEntries(names.map((name) => [name, name]));
const empty = (names: readonly string[], value: () => unknown): Record<string, unknown> =>
  Object.fromEntries(names.map((name) => [name, value()]));

const receipt = (text: string): never =>
  ({
    ...ids("fingerprint", "cycleId", "planId", "sourceBundleId", "sourceSnapshotId"),
    ...ids("rollbackBundleId", "rollbackSnapshotId", "status", "reviewStatus", "applyDecision"),
    ...empty(["actions", "gates", "checks", "reviewEvidenceRefs", "evalEvidenceRefs"], () => []),
    ...empty(["retrievalImpact", "conflictImpact", "retentionImpact", "summary"], () => ({})),
    id: text,
    generatedAt: AT,
  }) as never;

const rollback = (text: string): never =>
  ({
    protocol: "omega-memory-consolidation-rollback-apply/v0",
    ...ids("fingerprint", "mode", "status", "receiptId", "cycleId", "planId", "sourceBundleId"),
    ...ids("sourceSnapshotId", "currentBundleId", "currentSnapshotId", "rollbackBundleId"),
    ...ids("rollbackSnapshotId"),
    ...empty(["approvalEvidenceRefs", "releaseEvidenceRefs", "rollbackEvidenceRefs"], () => []),
    ...empty(["checks", "actions", "restoredRecordIds", "revertedRecordIds"], () => []),
    ...empty(["removedRecordIds"], () => []),
    ...empty(["summary"], () => ({})),
    diff: empty(["records", "blocks", "links"], () =>
      empty(["added", "removed", "changed", "unchanged"], () => []),
    ),
    applied: false,
    id: text,
    generatedAt: AT,
  }) as never;

/** An exact index: FAISS only ranks, the sidecar file is the store. */
class FlatIndex {
  private readonly rows: (readonly number[])[] = [];
  constructor(readonly dim: number) {}
  add(row: readonly number[]): void {
    this.rows.push(row);
  }
  ntotal(): number {
    return this.rows.length;
  }
  search(): { labels: number[]; distances: number[] } {
    return { labels: this.rows.map((_, index) => index), distances: this.rows.map(() => 1) };
  }
}
export const faissRecord = (text: string): never =>
  ({ scope: "agent", agentId: "a", content: text, tags: [], importance: 0.5 }) as never;
export async function openFaiss(directory: string) {
  const { FaissMemoryStore } = await import("./backends/memory-faiss.js");
  const options = { indexConstructor: FlatIndex, embedder: null } as never;
  return FaissMemoryStore.open(path.join(directory, "faiss.json"), options);
}

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52];
export const mediaTenant = (orgId: string) => ({ scope: "org" as const, orgId });
/** A small image that carries `text`. */
export const media = (text: string): Uint8Array =>
  Uint8Array.from([...PNG, ...new TextEncoder().encode(text)]);

export const PINNED_STORES: readonly PinnedStoreCase[] = [
  {
    name: "consolidation receipts",
    isData: (file) => file === "receipts.json",
    async open(directory) {
      const { FileMemoryConsolidationReceiptStore } = await import("./stores/memory.js");
      const store = new FileMemoryConsolidationReceiptStore(path.join(directory, "receipts.json"));
      return {
        write: (text) => store.save(receipt(text)),
        read: async () => JSON.stringify(await store.list()),
      };
    },
  },
  {
    name: "consolidation rollback results",
    isData: (file) => file === "rollbacks.json",
    async open(directory) {
      const { FileMemoryConsolidationRollbackApplyStore } = await import("./stores/memory.js");
      const file = path.join(directory, "rollbacks.json");
      const store = new FileMemoryConsolidationRollbackApplyStore(file);
      return {
        write: (text) => store.save(rollback(text)),
        read: async () => JSON.stringify(await store.list()),
      };
    },
  },
  {
    name: "temporal decisions",
    isData: (file) => file === "decisions.json",
    async open(directory) {
      const { FileTemporalDecisionStore } = await import("./temporal/decision-store.js");
      const { openTemporalContradictionDecision } = await import("./temporal/decision.js");
      const { createBitemporalEnvelope } = await import("./temporal/envelope.js");
      const store = new FileTemporalDecisionStore(path.join(directory, "decisions.json"));
      const envelope = createBitemporalEnvelope({
        validFrom: AT,
        recordedAt: AT,
        coverage: "asserted",
      });
      return {
        write: (text) =>
          store.put(
            openTemporalContradictionDecision({
              id: text,
              scopeKey: "workspace:acme",
              openedAt: "2026-02-01T00:00:00.000Z",
              basis: "explicit",
              subjectKey: "refunds",
              held: { id: "held", authority: "human", envelope },
              incoming: { id: "incoming", authority: "unverified", envelope },
              heldSummary: "held policy",
              incomingSummary: "new claim",
            }),
          ),
        read: async () => JSON.stringify(await store.list()),
      };
    },
  },
  {
    name: "FAISS sidecar",
    isData: (file) => file === "faiss.json",
    async open(directory) {
      const store = await openFaiss(directory);
      return {
        write: (text) => store.put(faissRecord(text)),
        read: async () => JSON.stringify(await store.list()),
      };
    },
  },
  {
    name: "media vault",
    isData: (file) => /\.(blob|meta\.json)$/.test(file),
    async open(directory) {
      const { FileSystemMediaVault } = await import("./multimodal/vault.js");
      const vault = new FileSystemMediaVault(directory);
      const tenant = mediaTenant("acme");
      return {
        write: (text) => vault.put({ tenant, bytes: media(text), filename: `${text}.png` }),
        read: async () => {
          let all = "";
          for (const artifact of await vault.list(tenant)) {
            const { bytes } = await vault.get(artifact.artifactRef, tenant);
            all += `${JSON.stringify(artifact)} ${Buffer.from(bytes).toString("latin1")}\n`;
          }
          return all;
        },
      };
    },
  },
];

/** Every regular file below `directory`, by relative path. */
export function treeOf(directory: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of readdirSync(directory).sort()) {
    const file = path.join(directory, name);
    const kind = lstatSync(file);
    if (kind.isFile()) out[name] = readFileSync(file, "latin1");
    if (kind.isDirectory())
      for (const [below, text] of Object.entries(treeOf(file))) out[path.join(name, below)] = text;
  }
  return out;
}

type Row = Record<string, unknown>;
/**
 * A stand-in for the `kuzu` package whose database is one JSON file, for the statements the store makes. As the engine does, it opens and creates its
 * files by path. `on` runs after a named step.
 */
export function fakeKuzu(on: (step: "tables listed" | "copy closed") => void = () => undefined) {
  class Database {
    readonly tables: Record<string, Row[]>;
    constructor(readonly path: string) {
      this.tables =
        path !== ":memory:" && existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
      this.flush();
    }
    flush(): void {
      if (this.path !== ":memory:") writeFileSync(this.path, JSON.stringify(this.tables));
    }
    async close(): Promise<void> {
      if (this.path.endsWith(".rebuild")) on("copy closed");
    }
  }
  class Connection {
    constructor(private readonly db: Database) {}
    private rows(name: string): Row[] {
      this.db.tables[name] ??= [];
      return this.db.tables[name];
    }
    private answer(rows: Row[] = []) {
      return { getAll: async () => rows.map((row) => ({ ...row })), close() {} };
    }
    async query(text: string) {
      const created = /CREATE NODE TABLE (?:IF NOT EXISTS )?(\w+)/.exec(text)?.[1];
      if (created !== undefined) this.rows(created);
      if (text.startsWith("CALL show_tables")) {
        const names = Object.keys(this.db.tables).map((name) => ({ name }));
        on("tables listed");
        return this.answer(names);
      }
      const table = /MATCH \(r:(\w+)\)/.exec(text)?.[1];
      if (table !== undefined && text.includes("RETURN max"))
        return this.answer([
          { m: Math.max(0, ...this.rows(table).map((row) => Number(row["seq"]))) },
        ]);
      return this.answer(table === undefined ? [] : this.rows(table));
    }
    async prepare(text: string) {
      return text;
    }
    async execute(text: string, params: Row) {
      const table = /\((?:[rv])?:(\w+)/.exec(text)?.[1] ?? "";
      const own = (row: Row): boolean => row["id"] === params["id"];
      if (text.startsWith("CREATE") || text.startsWith("MERGE"))
        this.db.tables[table] = [
          ...this.rows(table).filter((row) => text.startsWith("CREATE") || !own(row)),
          { ...params },
        ];
      else if (text.includes("DELETE"))
        this.db.tables[table] = this.rows(table).filter((row) => !own(row));
      else {
        const found = this.rows(table).filter((row) => !text.includes("$id") || own(row));
        return this.answer(text.includes("RETURN count") ? [{ n: found.length }] : found);
      }
      this.db.flush();
      return this.answer();
    }
    async close(): Promise<void> {}
  }
  return { loadModule: (async () => ({ Database, Connection })) as never };
}
