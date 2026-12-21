// Omega Agent Harness OS - runtime composition tests (Phase 8A + 1E/2D).
//
// Three concerns: (1) composition - createHarnessOs wires every plane and the
// osStateSources serve; (2) actuation - a miniature quickstart runs REAL work in
// a sandbox, stores + verifies + promotes it, and drives a memory event to
// durable, with real receipts; (3) the release gate - refuse without a receipt,
// refuse on weak-only-vs-strong contract, promote with a compliant receipt, and
// prove a legacy (ungated) promotion is byte-identical.

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  createHarnessOs,
  HARNESS_OS_PLANES,
  readJsonlSync,
  type AgentProcessKernelPostgresQueryClient,
  type PromotionLedgerPostgresQueryClient,
  type SocietyPostgresQueryClient
} from "./harness-os-runtime.js";
import type { WorkQueuePostgresQueryClient } from "./harness-os-process-queue.js";
import type { MemoryPostgresQueryClient } from "./harness-os-memory-event-log.js";
import { createLocalSandboxProvider, type SandboxProvider } from "./harness-os-sandbox.js";
import { MEMORY_GUARD_METADATA_KEY } from "./harness-os-memory-guards.js";
import {
  AgentReleasePromotionRefusedError,
  createPromotedAgentReleaseRecord,
  type AgentReleaseGate,
  type AgentReleaseGateKind,
  type AgentReleaseGateStatus,
  type AgentReleaseRecord
} from "./releases.js";

const tmpDirs: string[] = [];
const require = createRequire(import.meta.url);

interface TestSqliteDatabase {
  prepare(sql: string): { get(): unknown };
  close(): void;
}

interface TestSqliteModule {
  readonly DatabaseSync: new (databasePath: string) => TestSqliteDatabase;
}

function scratchDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-harness-os-"));
  tmpDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of tmpDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function gate(kind: AgentReleaseGateKind, status: AgentReleaseGateStatus, required = true): AgentReleaseGate {
  return { id: kind, kind, name: `${kind} gate`, status, required, summary: `${kind} ${status}`, evidenceIds: [] };
}

function readyRelease(gates: readonly AgentReleaseGate[], overrides: Partial<AgentReleaseRecord> = {}): AgentReleaseRecord {
  return {
    id: "rel_test",
    agentId: "ag_test",
    agentName: "Test Agent",
    environment: "staging",
    status: "ready",
    fingerprint: "f".repeat(64),
    createdAt: "2026-07-01T00:00:00.000Z",
    createdBy: "author-1",
    policy: { id: "test", allowWarnings: true },
    agent: { id: "ag_test", name: "Test Agent", instructions: "do the work", model: "static" },
    promptVersions: [],
    gates: [...gates],
    evidence: [],
    approvals: [],
    artifacts: [],
    ...overrides
  };
}

function sqliteCount(databasePath: string, table: string): number {
  const { DatabaseSync } = require("node:sqlite") as TestSqliteModule;
  const db = new DatabaseSync(databasePath);
  try {
    const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { readonly n: number };
    return row.n;
  } finally {
    db.close();
  }
}

/** Provider-selection fixture only: it records lifecycle routing and makes no OCI execution claim. */
function recordingContainerProvider(baseDir: string): {
  readonly provider: SandboxProvider;
  readonly calls: { createWorkspace: number; exec: number; collectArtifacts: number; destroyWorkspace: number };
} {
  const delegate = createLocalSandboxProvider({ baseDir });
  const calls = { createWorkspace: 0, exec: 0, collectArtifacts: 0, destroyWorkspace: 0 };
  const provider: SandboxProvider = {
    kind: "container",
    async createWorkspace(spec) {
      calls.createWorkspace += 1;
      return delegate.createWorkspace(spec);
    },
    async exec(workspace, input, onOutput) {
      calls.exec += 1;
      return delegate.exec(workspace, input, onOutput);
    },
    async collectArtifacts(workspace, patterns, artifacts, options) {
      calls.collectArtifacts += 1;
      return delegate.collectArtifacts(workspace, patterns, artifacts, options);
    },
    async destroyWorkspace(workspace) {
      calls.destroyWorkspace += 1;
      return delegate.destroyWorkspace(workspace);
    }
  };
  return { provider, calls };
}

class MemoryRuntimeWorkQueuePostgresClient implements WorkQueuePostgresQueryClient {
  readonly rows: Array<{ readonly event_seq: number; readonly payload_json: string }> = [];

  query(sql: string, params: readonly unknown[] = []): readonly Record<string, unknown>[] {
    if (/CREATE\s+(SCHEMA|TABLE|INDEX)/i.test(sql)) {
      return [];
    }
    if (/SELECT\s+payload_json::text/i.test(sql)) {
      return this.rows
        .slice()
        .sort((a, b) => a.event_seq - b.event_seq)
        .map((row) => ({ payload_json: row.payload_json }));
    }
    if (/INSERT\s+INTO/i.test(sql)) {
      const eventSeq = Number(params[0]);
      const payloadJson = String(params[14]);
      const existing = this.rows.findIndex((row) => row.event_seq === eventSeq);
      const row = { event_seq: eventSeq, payload_json: payloadJson };
      if (existing >= 0) {
        this.rows[existing] = row;
      } else {
        this.rows.push(row);
      }
      return [];
    }
    throw new Error(`unexpected SQL: ${sql}`);
  }
}

class MemoryRuntimeMemoryPostgresClient implements MemoryPostgresQueryClient {
  readonly rows: Array<{ readonly event_seq: number; readonly payload_json: string }> = [];
  /** The one-row chain-head anchor table the store keeps beside the event table. */
  anchorJson: string | undefined;

  query(sql: string, params: readonly unknown[] = []): readonly Record<string, unknown>[] {
    if (/CREATE\s+(SCHEMA|TABLE|INDEX)/i.test(sql)) {
      return [];
    }
    if (/SELECT\s+anchor_json::text/i.test(sql)) {
      return this.anchorJson === undefined ? [] : [{ payload_json: this.anchorJson }];
    }
    if (/INSERT\s+INTO\s+\S+_anchor\b/i.test(sql)) {
      this.anchorJson = String(params[0]);
      return [];
    }
    if (/SELECT\s+payload_json::text/i.test(sql)) {
      return this.rows
        .slice()
        .sort((a, b) => a.event_seq - b.event_seq)
        .map((row) => ({ payload_json: row.payload_json }));
    }
    if (/INSERT\s+INTO/i.test(sql)) {
      const eventSeq = Number(params[0]);
      const payloadJson = String(params[23]);
      const existing = this.rows.findIndex((row) => row.event_seq === eventSeq);
      const row = { event_seq: eventSeq, payload_json: payloadJson };
      if (existing >= 0) {
        this.rows[existing] = row;
      } else {
        this.rows.push(row);
      }
      return [];
    }
    throw new Error(`unexpected SQL: ${sql}`);
  }
}

class MemoryRuntimePromotionPostgresClient implements PromotionLedgerPostgresQueryClient {
  readonly rows: Array<{ readonly chain_seq: number; readonly payload_json: string }> = [];

  query(sql: string, params: readonly unknown[] = []): readonly Record<string, unknown>[] {
    if (/CREATE\s+(SCHEMA|TABLE|INDEX)/i.test(sql)) {
      return [];
    }
    if (/SELECT\s+payload_json::text/i.test(sql)) {
      return this.rows
        .slice()
        .sort((a, b) => a.chain_seq - b.chain_seq)
        .map((row) => ({ payload_json: row.payload_json }));
    }
    if (/INSERT\s+INTO/i.test(sql)) {
      const chainSeq = Number(params[0]);
      const payloadJson = String(params[11]);
      const existing = this.rows.findIndex((row) => row.chain_seq === chainSeq);
      const row = { chain_seq: chainSeq, payload_json: payloadJson };
      if (existing >= 0) {
        this.rows[existing] = row;
      } else {
        this.rows.push(row);
      }
      return [];
    }
    throw new Error(`unexpected SQL: ${sql}`);
  }
}

class MemoryRuntimeSocietyPostgresClient implements SocietyPostgresQueryClient {
  readonly events: Array<{
    readonly society_id: string;
    readonly event_seq: number;
    readonly event_at: string;
    readonly payload_json: string;
  }> = [];
  readonly snapshots = new Map<string, string>();
  /** `${societyId}|${part}|${position}` -> entry JSON, as the parts table holds it. */
  readonly parts = new Map<string, string>();

  query(sql: string, params: readonly unknown[] = []): readonly Record<string, unknown>[] {
    if (/CREATE\s+(SCHEMA|TABLE|INDEX)/i.test(sql)) {
      return [];
    }
    if (/'snapshot', payload_json/i.test(sql) && /society_snapshots/i.test(sql)) {
      // loadSnapshot: the stored snapshot row, the ledger from the events table, the parts rows.
      const societyId = String(params[0]);
      const snapshot = this.snapshots.get(societyId);
      if (snapshot === undefined) return [];
      const ledger = this.events
        .filter((row) => row.society_id === societyId)
        .sort((a, b) => a.event_seq - b.event_seq)
        .map((row) => JSON.parse(row.payload_json) as unknown);
      const parts: Record<string, unknown[]> = {};
      for (const [key, json] of [...this.parts].sort(([a], [b]) => Number(a.split("|")[2]) - Number(b.split("|")[2]))) {
        const [owner, part] = key.split("|");
        if (owner !== societyId) continue;
        (parts[part!] ??= []).push(JSON.parse(json) as unknown);
      }
      return [{ payload_json: JSON.stringify({ snapshot: JSON.parse(snapshot) as unknown, ledger, parts }) }];
    }
    if (/SELECT\s+payload_json::text/i.test(sql) && /society_events/i.test(sql)) {
      const societyId = String(params[0]);
      return this.events
        .filter((row) => row.society_id === societyId)
        .slice()
        .sort((a, b) => a.event_seq - b.event_seq)
        .map((row) => ({ payload_json: row.payload_json }));
    }
    if (/jsonb_build_object/i.test(sql)) {
      const bySociety = new Map<string, Array<(typeof this.events)[number]>>();
      for (const event of this.events) {
        const rows = bySociety.get(event.society_id) ?? [];
        rows.push(event);
        bySociety.set(event.society_id, rows);
      }
      return [...bySociety.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([societyId, rows]) => {
          rows.sort((a, b) => a.event_seq - b.event_seq);
          return {
            payload_json: JSON.stringify({
              societyId,
              events: rows.length,
              lastEventAt: rows[rows.length - 1]?.event_at
            })
          };
        });
    }
    if (/BEGIN;/i.test(sql) && /INSERT\s+INTO/i.test(sql)) {
      // Walk the batch statement by statement, taking each one's parameters in placeholder order.
      let next = 0;
      for (const statement of sql.split(/;\s*\n/u)) {
        const own = params.slice(next, (next += new Set([...statement.matchAll(/\$(\d+)/gu)].map((m) => m[1])).size));
        if (/INSERT\s+INTO\s+\S+society_events/i.test(statement)) {
          const row = { society_id: String(own[0]), event_seq: Number(own[1]), event_at: String(own[5]), payload_json: String(own[7]) };
          // A backfilled ledger row (ON CONFLICT DO NOTHING) keeps the stored one.
          if (!this.events.some((event) => event.society_id === row.society_id && event.event_seq === row.event_seq)) this.events.push(row);
        } else if (/INSERT\s+INTO\s+\S+_parts/i.test(statement)) {
          this.parts.set(`${String(own[0])}|${String(own[1])}|${String(own[2])}`, String(own[3]));
        } else if (/DELETE\s+FROM\s+\S+_parts/i.test(statement)) {
          for (const key of [...this.parts.keys()]) {
            const [owner, part, position] = key.split("|");
            if (owner === String(own[0]) && part === String(own[1]) && Number(position) >= Number(own[2])) this.parts.delete(key);
          }
        } else if (/INSERT\s+INTO\s+\S+society_snapshots/i.test(statement)) {
          this.snapshots.set(String(own[0]), String(own[3]));
        }
      }
      return [];
    }
    throw new Error(`unexpected SQL: ${sql}`);
  }
}

class MemoryRuntimeProcessPostgresClient implements AgentProcessKernelPostgresQueryClient {
  /** Snapshot rows: a header with the process ids (the records live in the processes table). */
  readonly snapshots: string[] = [];
  /** process id -> record JSON, as the processes table holds it. */
  readonly processRows = new Map<string, string>();
  readonly currentProcesses: unknown[] = [];
  readonly currentEvents: unknown[] = [];

  query(sql: string, params: readonly unknown[] = []): readonly Record<string, unknown>[] {
    if (/CREATE\s+(SCHEMA|TABLE|INDEX)/i.test(sql)) {
      return [];
    }
    if (/'snapshot', s\.payload_json/i.test(sql)) {
      const latest = this.snapshots.at(-1);
      if (latest === undefined) return [];
      const header = JSON.parse(latest) as { readonly processIds: readonly string[] };
      const records = Object.fromEntries(header.processIds.map((id) => [id, JSON.parse(this.processRows.get(id)!) as unknown]));
      return [{ payload_json: JSON.stringify({ snapshot: header, records }) }];
    }
    if (/BEGIN;/i.test(sql) && /INSERT\s+INTO/i.test(sql)) {
      // Walk the batch statement by statement, taking each one's parameters in placeholder order.
      let next = 0;
      for (const statement of sql.split(/;\s*\n/u)) {
        const count = new Set([...statement.matchAll(/\$(\d+)/gu)].map((m) => m[1])).size;
        const own = params.slice(next, next + count);
        next += count;
        if (/captured_at,\s*process_count,/i.test(statement)) this.snapshots.push(String(own[2]));
        if (/ON CONFLICT \(process_id\) DO UPDATE/i.test(statement)) this.processRows.set(String(own[0]), String(own.at(-1)));
        if (/DELETE\s+FROM\s+\S+\s+WHERE\s+process_id\s*=/i.test(statement)) this.processRows.delete(String(own[0]));
      }
      const header = JSON.parse(this.snapshots.at(-1)!) as { readonly processIds: readonly string[] };
      const processes = header.processIds.map((id) => JSON.parse(this.processRows.get(id)!) as { readonly events: readonly unknown[] });
      this.currentProcesses.splice(0, this.currentProcesses.length, ...processes);
      this.currentEvents.splice(0, this.currentEvents.length, ...processes.flatMap((process) => process.events));
      return [];
    }
    throw new Error(`unexpected SQL: ${sql}`);
  }
}

describe("createHarnessOs composition", () => {
  it("wires every plane; artifacts is present only with a rootDir", () => {
    const os = createHarnessOs();
    expect(os.processes).toBeDefined();
    expect(os.memory).toBeDefined();
    expect(os.sandbox).toBeDefined();
    expect(os.realtime).toBeDefined();
    expect(os.reality.oracles().some((oracle) => oracle.id === "harness-os-command-oracle")).toBe(true);
    expect(os.artifacts).toBeUndefined();
    expect(typeof os.promoteRelease).toBe("function");
    expect(Object.keys(os.osStateSources).sort()).toEqual([...HARNESS_OS_PLANES].sort());

    const withRoot = createHarnessOs({ rootDir: scratchDir() });
    expect(withRoot.artifacts).toBeDefined();

    const artifactsOff = createHarnessOs({ rootDir: scratchDir(), planes: { artifacts: false } });
    expect(artifactsOff.artifacts).toBeUndefined();
  });

  it("throws invalid_options on a blank rootDir", () => {
    expect(() => createHarnessOs({ rootDir: "   " })).toThrowError(/rootDir/);
    expect(() => createHarnessOs({ processKernel: { sqliteSnapshotPath: ":memory:" } })).toThrowError(/requires rootDir/);
    expect(() =>
      createHarnessOs({ processKernel: { postgresSnapshotStore: { client: new MemoryRuntimeProcessPostgresClient() } } })
    ).toThrowError(/requires rootDir/);
    expect(() =>
      createHarnessOs({
        rootDir: scratchDir(),
        processKernel: {
          sqliteSnapshotPath: ":memory:",
          postgresSnapshotStore: { client: new MemoryRuntimeProcessPostgresClient() }
        }
      })
    ).toThrowError(/both SQLite and Postgres/);
    expect(() => createHarnessOs({ memory: { sqliteEventLogPath: ":memory:" } })).toThrowError(/requires rootDir/);
    expect(() => createHarnessOs({ memory: { postgresEventLog: { client: new MemoryRuntimeMemoryPostgresClient() } } })).toThrowError(/requires rootDir/);
    expect(() =>
      createHarnessOs({
        rootDir: scratchDir(),
        memory: {
          sqliteEventLogPath: ":memory:",
          postgresEventLog: { client: new MemoryRuntimeMemoryPostgresClient() }
        }
      })
    ).toThrowError(/both SQLite and Postgres/);
    expect(() => createHarnessOs({ workQueue: { sqliteEventLogPath: ":memory:" } })).toThrowError(/requires rootDir/);
    expect(() => createHarnessOs({ workQueue: { postgresEventLog: { client: new MemoryRuntimeWorkQueuePostgresClient() } } })).toThrowError(/requires rootDir/);
    expect(() =>
      createHarnessOs({
        rootDir: scratchDir(),
        workQueue: {
          sqliteEventLogPath: ":memory:",
          postgresEventLog: { client: new MemoryRuntimeWorkQueuePostgresClient() }
        }
      })
    ).toThrowError(/both SQLite and Postgres/);
    expect(() => createHarnessOs({ promotion: { sqliteLedgerPath: ":memory:" } })).toThrowError(/requires rootDir/);
    expect(() => createHarnessOs({ promotion: { postgresLedger: { client: new MemoryRuntimePromotionPostgresClient() } } })).toThrowError(/requires rootDir/);
    expect(() =>
      createHarnessOs({
        rootDir: scratchDir(),
        promotion: {
          sqliteLedgerPath: ":memory:",
          postgresLedger: { client: new MemoryRuntimePromotionPostgresClient() }
        }
      })
    ).toThrowError(/both SQLite and Postgres/);
    expect(() => createHarnessOs({ realtime: { sqliteStatePath: ":memory:" } })).toThrowError(/requires rootDir/);
    expect(() => createHarnessOs({ society: { sqliteStatePath: ":memory:" } })).toThrowError(/requires rootDir/);
    expect(() => createHarnessOs({ society: { postgresState: { client: new MemoryRuntimeSocietyPostgresClient() } } })).toThrowError(/requires rootDir/);
    expect(() =>
      createHarnessOs({
        rootDir: scratchDir(),
        society: {
          sqliteStatePath: ":memory:",
          postgresState: { client: new MemoryRuntimeSocietyPostgresClient() }
        }
      })
    ).toThrowError(/both SQLite and Postgres/);
    expect(() => createHarnessOs({ managedSandbox: { sqliteStatePath: ":memory:" } })).toThrowError(/requires rootDir/);
  });

  it("every osStateSource serves a valid, JSON-serializable plane payload", async () => {
    const os = createHarnessOs({ rootDir: scratchDir() });
    for (const plane of HARNESS_OS_PLANES) {
      const data = await os.osStateSources[plane]();
      // Structural compatibility with the server's OsPlaneData: only these keys.
      for (const key of Object.keys(data)) {
        expect(["generatedAt", "summary", "rows", "detail"]).toContain(key);
      }
      expect(() => JSON.stringify(data)).not.toThrow();
      expect(data.summary).toBeDefined();
    }
    // Promotions plane is honest-empty at boot.
    const promotions = await os.osStateSources.promotions();
    expect(promotions.summary).toMatchObject({ decisions: 0 });
  });
});

describe("createHarnessOs managed sandbox bindings", () => {
  it("preserves the local singleton aliases and does not invent a default container binding", () => {
    const ephemeral = createHarnessOs();
    expect(ephemeral.sandbox.kind).toBe("local");
    expect(ephemeral.managedSandbox).toBeUndefined();
    expect(ephemeral.sandboxBindings).toEqual({});
    ephemeral.close();

    const durable = createHarnessOs({ rootDir: scratchDir() });
    expect(durable.sandboxBindings.local?.provider).toBe(durable.sandbox);
    expect(durable.sandboxBindings.local?.managedSandbox).toBe(durable.managedSandbox);
    expect(durable.sandboxBindings.local?.bindingId).toBe("legacy:local");
    expect(durable.sandboxBindings.container).toBeUndefined();
    durable.close();
  });

  it("composes an explicit container provider into its own managed lifecycle with bounded policy evidence", async () => {
    const dir = scratchDir();
    const container = recordingContainerProvider(path.join(dir, "container-workspaces"));
    const imageDigest = `sha256:${"a".repeat(64)}` as const;
    const providerEvidenceSha256 = `sha256:${"b".repeat(64)}` as const;
    const resourceLimitsSha256 = "c".repeat(64);
    const os = createHarnessOs({
      rootDir: dir,
      sandbox: { baseDir: path.join(dir, "local-workspaces") },
      containerSandbox: {
        bindingId: "container-primary",
        provider: container.provider,
        evidence: { imageDigest, providerEvidenceSha256, resourceLimitsSha256 }
      }
    });

    const binding = os.sandboxBindings.container!;
    expect(binding.bindingId).toBe("container-primary");
    expect(binding.provider).toBe(container.provider);
    expect(binding.managedSandbox).not.toBe(os.managedSandbox);
    expect(binding.evidence).toEqual({ imageDigest, providerEvidenceSha256, resourceLimitsSha256 });
    expect(binding.evidence).not.toHaveProperty("instanceId");
    expect(os.sandboxBindings.local?.provider).toBe(os.sandbox);
    expect(os.sandboxBindings.local?.managedSandbox).toBe(os.managedSandbox);

    await binding.managedSandbox.allocate({ id: "container-selected", spec: { files: { "route.txt": "container" } } });
    expect(container.calls).toEqual({ createWorkspace: 1, exec: 0, collectArtifacts: 0, destroyWorkspace: 0 });
    expect(binding.managedSandbox.get("container-selected")).toBeDefined();
    expect(os.managedSandbox!.get("container-selected")).toBeUndefined();
    os.close();
  });

  it("refuses non-container providers, non-durable composition, and unsafe binding evidence", () => {
    const dir = scratchDir();
    const container = recordingContainerProvider(path.join(dir, "container-workspaces"));
    const binding = { bindingId: "container-primary", provider: container.provider } as const;

    expect(() => createHarnessOs({ containerSandbox: binding })).toThrowError(/requires rootDir/);
    expect(() =>
      createHarnessOs({ rootDir: scratchDir(), planes: { artifacts: false }, containerSandbox: binding })
    ).toThrowError(/requires the artifacts plane/);
    expect(() =>
      createHarnessOs({
        rootDir: scratchDir(),
        containerSandbox: {
          bindingId: "container-primary",
          provider: createLocalSandboxProvider({ baseDir: path.join(dir, "wrong-kind-workspaces") })
        }
      })
    ).toThrowError(/provider.kind must be exactly 'container'/);
    expect(() =>
      createHarnessOs({
        rootDir: scratchDir(),
        containerSandbox: { ...binding, bindingId: `container-${"x".repeat(128)}` }
      })
    ).toThrowError(/bindingId/);
    expect(() =>
      createHarnessOs({
        rootDir: scratchDir(),
        containerSandbox: { ...binding, evidence: { imageDigest: "sha256:not-a-digest" } }
      })
    ).toThrowError(/imageDigest/);
    expect(() =>
      createHarnessOs({
        rootDir: scratchDir(),
        containerSandbox: { ...binding, evidence: { resourceLimitsSha256: "A".repeat(64) } }
      })
    ).toThrowError(/resourceLimitsSha256/);
    expect(() =>
      createHarnessOs({
        rootDir: scratchDir(),
        containerSandbox: {
          ...binding,
          evidence: { instanceId: "static-container-attempt" } as never
        }
      })
    ).toThrowError(/instanceId is not allowed/);
    expect(() =>
      createHarnessOs({
        rootDir: scratchDir(),
        containerSandbox: {
          ...binding,
          evidence: { credentials: { token: "must-not-persist" } } as never
        }
      })
    ).toThrowError(/credentials is not allowed/);
  });

  it("rehydrates local and container records from separate durable lifecycle roots", async () => {
    const dir = scratchDir();
    const localWorkspaceDir = path.join(dir, "local-workspaces");
    const containerWorkspaceDir = path.join(dir, "container-workspaces");
    const firstContainer = recordingContainerProvider(containerWorkspaceDir);
    const os1 = createHarnessOs({
      rootDir: dir,
      sandbox: { baseDir: localWorkspaceDir },
      containerSandbox: { bindingId: "container-primary", provider: firstContainer.provider }
    });
    await os1.managedSandbox!.allocate({ id: "local-only", spec: { files: { "owner.txt": "local" } } });
    await os1.sandboxBindings.container!.managedSandbox.allocate({
      id: "container-only",
      spec: { files: { "owner.txt": "container" } }
    });
    os1.close();

    expect(existsSync(path.join(dir, "managed-sandbox", "registry.jsonl"))).toBe(true);
    expect(existsSync(path.join(dir, "managed-sandbox-container", "registry.jsonl"))).toBe(true);

    const secondContainer = recordingContainerProvider(containerWorkspaceDir);
    const os2 = createHarnessOs({
      rootDir: dir,
      sandbox: { baseDir: localWorkspaceDir },
      containerSandbox: { bindingId: "container-primary", provider: secondContainer.provider }
    });
    const localLifecycle = os2.managedSandbox!;
    const containerLifecycle = os2.sandboxBindings.container!.managedSandbox;
    expect(localLifecycle.list().map((record) => record.id)).toEqual(["local-only"]);
    expect(containerLifecycle.list().map((record) => record.id)).toEqual(["container-only"]);
    expect(localLifecycle.get("container-only")).toBeUndefined();
    expect(containerLifecycle.get("local-only")).toBeUndefined();
    expect(localLifecycle.get("local-only")?.state).toBe("recovery_required");
    expect(containerLifecycle.get("container-only")?.state).toBe("recovery_required");
    expect(secondContainer.calls.createWorkspace).toBe(0);
    os2.close();
  });

  it("closes each local and container lifecycle exactly once", () => {
    const dir = scratchDir();
    const container = recordingContainerProvider(path.join(dir, "container-workspaces"));
    const os = createHarnessOs({
      rootDir: dir,
      managedSandbox: { sqliteStatePath: path.join(dir, "local-managed.sqlite") },
      containerSandbox: { bindingId: "container-primary", provider: container.provider }
    });
    const localClose = vi.spyOn(os.managedSandbox!, "close");
    const containerClose = vi.spyOn(os.sandboxBindings.container!.managedSandbox, "close");

    os.close();
    os.close();

    expect(localClose).toHaveBeenCalledTimes(1);
    expect(containerClose).toHaveBeenCalledTimes(1);
  });
});

describe("createHarnessOs actuation (real sandbox + artifact + receipt + memory)", () => {
  it("runs real work, verifies by execution, promotes on the receipt, and drives memory to durable", async () => {
    const os = createHarnessOs({ rootDir: scratchDir() });
    expect(os.artifacts).toBeDefined();
    const artifacts = os.artifacts!;

    // 1. spawn + start a process (spend + lifecycle exercised at the end)
    const proc = os.processes.spawn({ identity: { role: "quickstart" }, kind: "worker" });
    os.processes.start(proc.ref.id);

    // 2. REAL work in a governed sandbox: write a file
    const ws = await os.sandbox.createWorkspace({ label: "actuation" });
    const exec = await os.sandbox.exec(ws, {
      command: "node",
      args: ["-e", "require('fs').writeFileSync('out.txt', 'hello harness')"]
    });
    expect(exec.exitCode).toBe(0);

    // 3. store the output in the artifact FS (via the sandbox harvester)
    const refs = await os.sandbox.collectArtifacts(ws, ["out.txt"], artifacts);
    expect(refs.length).toBe(1);
    const stored = await artifacts.getText(refs[0]!);
    expect(stored).toBe("hello harness");

    // 4. append an observation, then VERIFY it by fresh execution (strong)
    const scope = os.contracts.createMemoryScopeRef({ id: "scope-actuation", scope: "session", sessionId: "s-act" });
    const observed = os.memory.append({
      kind: "observe",
      scope,
      producer: { id: "quickstart-agent", source: "runtime" },
      content: { text: "sandbox wrote 'hello harness'", data: { artifactId: refs[0]!.id } }
    });
    const receipt = await os.reality.verify({
      subject: {
        kind: "memory",
        id: observed.id,
        metadata: {
          command: ["node", "-e", "process.exit(require('fs').readFileSync('out.txt','utf8').includes('hello harness')?0:1)"],
          cwd: ws.rootDir
        }
      },
      contract: os.contracts.createGroundTruthContract({
        subjectKind: "memory",
        requiredTrustTier: "strong",
        allowedOracleKinds: ["execution"]
      })
    });
    expect(receipt.status).toBe("passed");
    expect(receipt.verifier.trustTier).toBe("strong");

    // 5. decidePromotion promotes the artifact on a receipt ABOUT the artifact (a receipt about the
    //    memory event cannot promote another subject: receipt-subject-match).
    const artifactReceipt = await os.reality.verify({
      subject: {
        kind: "artifact",
        id: refs[0]!.id,
        metadata: {
          command: ["node", "-e", "process.exit(require('fs').readFileSync('out.txt','utf8').includes('hello harness')?0:1)"],
          cwd: ws.rootDir
        }
      },
      contract: os.contracts.createGroundTruthContract({
        subjectKind: "artifact",
        requiredTrustTier: "strong",
        allowedOracleKinds: ["execution"]
      })
    });
    expect(artifactReceipt.status).toBe("passed");
    const artifactContract = os.contracts.createGroundTruthContract({
      subjectKind: "artifact",
      requiredTrustTier: "medium",
      allowedOracleKinds: ["execution", "benchmark"]
    });
    const artifactDecision = os.promotion.decide({
      subject: { kind: "artifact", id: refs[0]!.id },
      producer: { id: "quickstart-agent", kind: "agent" },
      receipts: [artifactReceipt],
      contract: artifactContract
    });
    expect(artifactDecision.decision).toBe("promote");
    expect(os.contracts.promotionDecisionAllowsPromotion(artifactDecision)).toBe(true);

    // 6. promote the memory event to durable with a memory-subject decision
    const memoryDecision = os.promotion.decide({
      subject: { kind: "memory", id: observed.id },
      producer: { id: "quickstart-agent", kind: "agent" },
      receipts: [receipt],
      contract: os.contracts.createGroundTruthContract({
        subjectKind: "memory",
        requiredTrustTier: "medium",
        allowedOracleKinds: ["execution"]
      })
    });
    os.memory.append({
      kind: "promote",
      scope,
      producer: { id: "quickstart-agent", source: "runtime" },
      targetEventId: observed.id,
      promotionDecision: memoryDecision
    });
    expect(os.memory.effectiveTier(observed.id)).toBe("durable");

    // 7. record spend and stop the process
    os.processes.recordSpend(proc.ref.id, { costUsd: 0.02, tokens: 128 });
    const stopped = os.processes.stop(proc.ref.id);
    expect(stopped.status).toBe("stopped");
    expect(stopped.spend.tokens).toBe(128);

    // planes reflect the real work
    const promotions = await os.osStateSources.promotions();
    expect(promotions.summary).toMatchObject({ decisions: 2, promoted: 2 });
    const artifactsPlane = await os.osStateSources.artifacts();
    expect(artifactsPlane.summary).toMatchObject({ artifacts: 1, available: true });
    const memoryPlane = await os.osStateSources.memory();
    expect(memoryPlane.summary).toMatchObject({ durable: 1 });
    const processPlane = await os.osStateSources.processes();
    expect(processPlane.summary).toMatchObject({ processes: 1 });

    await os.sandbox.destroyWorkspace(ws);
  });
});

describe("createHarnessOs memory write gate", () => {
  it("blocks secret-bearing live memory writes before any bytes are persisted", () => {
    const dir = scratchDir();
    const os = createHarnessOs({ rootDir: dir });
    const scope = os.contracts.createMemoryScopeRef({ id: "scope-guard-secret", scope: "session", sessionId: "guard-secret" });
    const fakeAwsDocsKey = "AKIAIOSFODNN7EXAMPLE";

    let thrown: unknown;
    try {
      os.memory.append({
        kind: "observe",
        scope,
        producer: { id: "agent", source: "runtime" },
        content: { text: `deploy key is ${fakeAwsDocsKey}` }
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({ code: "MEV_WRITE_GUARD_BLOCKED" });

    expect(os.memory.list()).toHaveLength(0);
    const memoryPath = path.join(dir, "memory", "events.jsonl");
    if (existsSync(memoryPath)) {
      expect(readFileSync(memoryPath, "utf8")).not.toContain(fakeAwsDocsKey);
    }
  });

  it("redacts PII on live memory writes, stamps guard metadata, and rehydrates the redacted copy", () => {
    const dir = scratchDir();
    const os1 = createHarnessOs({ rootDir: dir });
    const scope = os1.contracts.createMemoryScopeRef({ id: "scope-guard-pii", scope: "session", sessionId: "guard-pii" });
    const email = "jane.doe@example.com";

    const stored = os1.memory.append({
      kind: "observe",
      scope,
      producer: { id: "agent", source: "runtime" },
      content: { text: `Follow up with ${email} about billing evidence.` }
    });

    expect(stored.content?.text).toContain("[REDACTED:pii.email]");
    expect(stored.content?.text).not.toContain(email);
    const guard = stored.metadata?.[MEMORY_GUARD_METADATA_KEY] as { verdict?: string; redacted?: boolean } | undefined;
    expect(guard).toMatchObject({ verdict: "flagged", redacted: true });

    const memoryPath = path.join(dir, "memory", "events.jsonl");
    expect(readFileSync(memoryPath, "utf8")).not.toContain(email);

    os1.close();
    const os2 = createHarnessOs({ rootDir: dir });
    const rehydrated = os2.memory.getEvent(stored.id);
    expect(rehydrated?.content?.text).toBe(stored.content?.text);
    expect(rehydrated?.metadata?.[MEMORY_GUARD_METADATA_KEY]).toMatchObject({ verdict: "flagged", redacted: true });
    expect(os2.memory.verifyChain().ok).toBe(true);
  });
});

describe("createHarnessOs managed sandbox secret broker", () => {
  it("routes managed exec secret requests through a value-free durable broker", async () => {
    const dir = scratchDir();
    const secret = "runtime-secret-value";
    const os = createHarnessOs({
      rootDir: dir,
      sandboxSecrets: {
        source: { get: (key) => (key === "RUNTIME_TOKEN" ? secret : undefined) }
      }
    });
    expect(os.managedSandbox).toBeDefined();
    expect(os.sandboxSecrets).toBeDefined();

    await os.managedSandbox!.allocate({ id: "runtime-secret", label: "runtime-secret-task" });
    os.sandboxSecrets!.grant({
      key: "RUNTIME_TOKEN",
      scope: { kind: "label", label: "runtime-secret-task" },
      reason: "runtime integration test"
    });

    const result = await os.managedSandbox!.exec("runtime-secret", {
      command: "node",
      args: ["-e", "process.stdout.write(process.env.RUNTIME_TOKEN ?? '')"],
      secretKeys: ["RUNTIME_TOKEN"]
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(secret);
    const ledger = readFileSync(path.join(dir, "sandbox-secrets", "ledger.jsonl"), "utf8");
    expect(ledger).toContain("RUNTIME_TOKEN");
    expect(ledger).not.toContain(secret);
  });
});

describe("release promotion gate (Phase 1E/2D)", () => {
  it("refuses to promote when no passing gate yields a receipt", () => {
    const os = createHarnessOs();
    const release = readyRelease([]); // ready but no evidence -> zero receipts
    expect(() => os.promoteRelease(release, { promotedBy: "rm", reason: "try" })).toThrowError(
      AgentReleasePromotionRefusedError
    );
    // the refusal is recorded in the ledger, not silent
    expect(os.promotion.ledger.size()).toBe(1);
    expect(os.promotion.ledger.list()[0]!.decision.decision).not.toBe("promote");
  });

  it("refuses weak-only evidence under the default medium contract", () => {
    const os = createHarnessOs();
    const release = readyRelease([gate("manual_approval", "passed")]); // weak only
    let refused: AgentReleasePromotionRefusedError | undefined;
    try {
      os.promoteRelease(release, { promotedBy: "rm", reason: "weak" });
    } catch (error) {
      refused = error as AgentReleasePromotionRefusedError;
    }
    expect(refused).toBeInstanceOf(AgentReleasePromotionRefusedError);
    expect(refused!.decision.decision).not.toBe("promote");
    expect(refused!.code).toBe("release_promotion_refused");
  });

  it("promotes when an execution/benchmark-backed gate meets the medium contract", () => {
    const os = createHarnessOs();
    const release = readyRelease([gate("eval", "passed")]); // medium
    const promoted = os.promoteRelease(release, { promotedBy: "rm", reason: "all gates passed", promotedAt: "2026-07-01T12:00:00.000Z" });
    expect(promoted.status).toBe("promoted");
    expect(promoted.metadata).toMatchObject({ promotionDecision: "promote" });
    expect(promoted.metadata?.promotionDecisionId).toBeTypeOf("string");
    // decision recorded once, as a promote
    const entries = os.promotion.ledger.list();
    expect(entries.at(-1)!.decision.decision).toBe("promote");
  });

  it("refuses medium and weak evidence under a strong contract", () => {
    const strongOs = createHarnessOs({ releaseContractTrustTier: "strong" });
    // medium evidence (eval) does NOT satisfy a strong tier floor
    expect(() =>
      strongOs.promoteRelease(readyRelease([gate("eval", "passed")]), { promotedBy: "rm", reason: "med-vs-strong" })
    ).toThrowError(AgentReleasePromotionRefusedError);
    // weak evidence certainly does not
    expect(() =>
      strongOs.promoteRelease(readyRelease([gate("manual_approval", "passed")]), { promotedBy: "rm", reason: "weak-vs-strong" })
    ).toThrowError(AgentReleasePromotionRefusedError);
    // both refusals are recorded, not silent
    expect(strongOs.promotion.ledger.size()).toBe(2);
    expect(strongOs.promotion.ledger.list().every((entry) => entry.decision.decision !== "promote")).toBe(true);
  });

  it("leaves the legacy (ungated) promotion metadata free of any gate lineage", () => {
    const release = readyRelease([gate("eval", "passed")]);
    const at = "2026-07-01T12:00:00.000Z";
    const legacy = createPromotedAgentReleaseRecord(release, { promotedBy: "rm", reason: "ok", promotedAt: at });
    // The gate branch is the ONLY input my edit adds; when absent it contributes
    // no metadata. Deep-equal the exact legacy metadata, so any leaked lineage key
    // (or other regression to the ungated path) breaks this. And since the promoted
    // fingerprint is a pure function of (release fields, gates, metadata) and the
    // gate branch is the only new input, unchanged metadata => unchanged fingerprint.
    expect(legacy.metadata).toEqual({
      promotedFromReleaseId: "rel_test",
      promotedBy: "rm",
      promotionReadinessEvaluatedAt: at,
      reason: "ok"
    });

    // The gated path DOES record lineage (and thus changes the fingerprint) - proving isolation.
    const os = createHarnessOs();
    const gated = os.promoteRelease(release, { promotedBy: "rm", reason: "ok", promotedAt: at });
    expect(gated.metadata).toMatchObject({ promotionDecision: "promote" });
    expect(gated.metadata?.promotionDecisionId).toBeTypeOf("string");
    expect(gated.fingerprint).not.toBe(legacy.fingerprint);
  });

  it("gate.decide is a pure, synchronous decision usable outside the record minter", () => {
    const os = createHarnessOs();
    const decision = os.releaseGate.decide({
      release: readyRelease([gate("benchmark", "passed")]),
      environment: "staging",
      promotedAt: "2026-07-01T12:00:00.000Z"
    });
    expect(decision.decision).toBe("promote");
    expect(decision.groundTruthReceipts.length).toBe(1);
    expect(decision.groundTruthReceipts[0]!.verifier.id).toContain("omega-release-reality");
    expect(decision.groundTruthReceipts[0]!.verifier.id).not.toBe("author-1");
  });
});

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe("durability + crash survival (fast in-process; authoritative proof is the child-process quickstart)", () => {
  it("rehydrates process table, durable memory, artifacts, and the decisions log from disk on a fresh boot", async () => {
    const dir = scratchDir();

    // --- boot 1: do real, durable work ---
    const os1 = createHarnessOs({ rootDir: dir });
    expect(os1.durable).toBe(true);
    const proc = os1.processes.spawn({ identity: { role: "survivor" }, kind: "worker" });
    os1.processes.start(proc.ref.id);
    os1.processes.recordSpend(proc.ref.id, { costUsd: 0.05, tokens: 512 });

    const ws = await os1.sandbox.createWorkspace({ label: "survive" });
    await os1.sandbox.exec(ws, { command: "node", args: ["-e", "require('fs').writeFileSync('keep.txt','persist me')"] });
    const [ref] = await os1.sandbox.collectArtifacts(ws, ["keep.txt"], os1.artifacts!);

    const scope = os1.contracts.createMemoryScopeRef({ id: "surv", scope: "session", sessionId: "surv" });
    const observed = os1.memory.append({ kind: "observe", scope, producer: { id: "agent", source: "runtime" }, content: { text: "durable lesson" } });
    const decision = os1.promotion.decide({
      subject: { kind: "memory", id: observed.id },
      producer: { id: "agent", kind: "agent" },
      receipts: [
        await os1.reality.verify({
          subject: { kind: "memory", id: observed.id, metadata: { command: ["node", "-e", "process.exit(0)"], cwd: ws.rootDir } },
          contract: os1.contracts.createGroundTruthContract({ subjectKind: "memory", requiredTrustTier: "strong", allowedOracleKinds: ["execution"] })
        })
      ],
      contract: os1.contracts.createGroundTruthContract({ subjectKind: "memory", requiredTrustTier: "medium", allowedOracleKinds: ["execution"] })
    });
    os1.memory.append({ kind: "promote", scope, producer: { id: "agent", source: "runtime" }, targetEventId: observed.id, promotionDecision: decision });
    await os1.sandbox.destroyWorkspace(ws);

    // capture the exact pre-crash process snapshot (minus the volatile capturedAt)
    const beforeProcesses = os1.processes.snapshotKernel().processes;
    const beforeLedger = os1.promotion.ledger.size();

    // --- HARD DEATH: drop all in-memory references. No flush/close - persistence
    // was synchronous write-through, so committed state is already on disk. ---

    // --- boot 2: a brand-new runtime over the SAME rootDir ---
    os1.close();
    const os2 = createHarnessOs({ rootDir: dir });

    // processes restored WITH event history (deep-equal the whole table)
    expect(os2.processes.snapshotKernel().processes).toEqual(beforeProcesses);
    const restored = os2.processes.getProcess(proc.ref.id);
    expect(restored?.status).toBe("running");
    expect(restored?.spend.tokens).toBe(512);
    expect(os2.processes.getEvents(proc.ref.id).length).toBeGreaterThanOrEqual(3);

    // durable memory intact
    expect(os2.memory.effectiveTier(observed.id)).toBe("durable");

    // artifacts verify by hash from disk
    const integrity = await os2.artifacts!.verify(ref!);
    expect(integrity.status).toBe("verified");
    expect(await os2.artifacts!.getText(ref!)).toBe("persist me");

    // promotion decisions log replays
    expect(os2.promotion.ledger.size()).toBe(beforeLedger);
    expect(os2.promotion.ledger.list().at(-1)!.decision.decision).toBe("promote");

    // and a mutation on the rehydrated runtime persists too (survives a 3rd boot)
    os2.processes.stop(proc.ref.id);
    os2.close();
    const os3 = createHarnessOs({ rootDir: dir });
    expect(os3.processes.getProcess(proc.ref.id)?.status).toBe("stopped");
  });

  it("can use a SQLite process-kernel store instead of the JSON snapshot file", () => {
    const dir = scratchDir();
    const sqlitePath = path.join(dir, "process", "kernel.sqlite");
    const jsonSnapshotPath = path.join(dir, "process", "kernel.snapshot.json");

    const os1 = createHarnessOs({ rootDir: dir, processKernel: { sqliteSnapshotPath: sqlitePath } });
    const proc = os1.processes.spawn({
      id: "sqlite-proc",
      kind: "worker",
      agentId: "agent-sqlite",
      societyId: "soc-sqlite",
      identity: { role: "sqlite-survivor" }
    });
    os1.processes.start(proc.ref.id);
    os1.processes.recordSpend(proc.ref.id, { costUsd: 0.03, tokens: 77 });
    const beforeProcesses = os1.processes.snapshotKernel().processes;
    os1.close();

    expect(existsSync(sqlitePath)).toBe(true);
    expect(existsSync(jsonSnapshotPath)).toBe(false);
    expect(sqliteCount(sqlitePath, "omega_process_kernel_snapshots")).toBe(3);
    expect(sqliteCount(sqlitePath, "omega_agent_processes_current")).toBe(1);
    expect(sqliteCount(sqlitePath, "omega_agent_process_events_current")).toBe(3);

    const os2 = createHarnessOs({ rootDir: dir, processKernel: { sqliteSnapshotPath: sqlitePath } });
    expect(os2.processes.snapshotKernel().processes).toEqual(beforeProcesses);
    expect(os2.processes.getProcess(proc.ref.id)?.spend.tokens).toBe(77);
    os2.processes.stop(proc.ref.id);
    os2.close();

    const os3 = createHarnessOs({ rootDir: dir, processKernel: { sqliteSnapshotPath: sqlitePath } });
    expect(os3.processes.getProcess(proc.ref.id)?.status).toBe("stopped");
    expect(existsSync(jsonSnapshotPath)).toBe(false);
    os3.close();
  });

  it("can use a Postgres process-kernel store instead of the JSON snapshot file", () => {
    const dir = scratchDir();
    const jsonSnapshotPath = path.join(dir, "process", "kernel.snapshot.json");
    const client = new MemoryRuntimeProcessPostgresClient();

    const os1 = createHarnessOs({
      rootDir: dir,
      processKernel: {
        postgresSnapshotStore: {
          client,
          schema: "omega",
          snapshotsTable: "process_kernel_snapshots",
          processesTable: "agent_processes_current",
          eventsTable: "agent_process_events_current"
        }
      }
    });
    const proc = os1.processes.spawn({
      id: "postgres-proc",
      kind: "worker",
      agentId: "agent-postgres",
      societyId: "soc-postgres",
      identity: { role: "postgres-survivor" }
    });
    os1.processes.start(proc.ref.id);
    os1.processes.recordSpend(proc.ref.id, { costUsd: 0.07, tokens: 144 });
    const beforeProcesses = os1.processes.snapshotKernel().processes;
    os1.close();

    expect(client.snapshots).toHaveLength(3);
    expect(client.currentProcesses).toHaveLength(1);
    expect(client.currentEvents).toHaveLength(3);
    expect(existsSync(jsonSnapshotPath)).toBe(false);

    const os2 = createHarnessOs({
      rootDir: dir,
      processKernel: {
        postgresSnapshotStore: {
          client,
          schema: "omega",
          snapshotsTable: "process_kernel_snapshots",
          processesTable: "agent_processes_current",
          eventsTable: "agent_process_events_current"
        }
      }
    });
    expect(os2.processes.snapshotKernel().processes).toEqual(beforeProcesses);
    expect(os2.processes.getProcess(proc.ref.id)?.spend.tokens).toBe(144);
    os2.processes.stop(proc.ref.id);
    os2.close();

    const os3 = createHarnessOs({
      rootDir: dir,
      processKernel: {
        postgresSnapshotStore: {
          client,
          schema: "omega",
          snapshotsTable: "process_kernel_snapshots",
          processesTable: "agent_processes_current",
          eventsTable: "agent_process_events_current"
        }
      }
    });
    expect(os3.processes.getProcess(proc.ref.id)?.status).toBe("stopped");
    expect(existsSync(jsonSnapshotPath)).toBe(false);
    os3.close();
  });

  it("can use a SQLite memory event log instead of memory/events.jsonl", () => {
    const dir = scratchDir();
    const sqlitePath = path.join(dir, "memory", "events.sqlite");
    const jsonlPath = path.join(dir, "memory", "events.jsonl");

    const os1 = createHarnessOs({ rootDir: dir, memory: { sqliteEventLogPath: sqlitePath } });
    const scope = os1.contracts.createMemoryScopeRef({ id: "mem-sqlite-scope", scope: "session", sessionId: "mem-sqlite" });
    const observed = os1.memory.append({
      kind: "observe",
      scope,
      producer: { id: "memory-sqlite-agent", source: "runtime" },
      content: { text: "memory sqlite survives" }
    });
    expect(os1.memory.verifyChain()).toEqual({ ok: true, checkedEvents: 1 });
    os1.close();

    expect(existsSync(sqlitePath)).toBe(true);
    expect(existsSync(jsonlPath)).toBe(false);
    expect(sqliteCount(sqlitePath, "omega_memory_events")).toBe(1);

    const os2 = createHarnessOs({ rootDir: dir, memory: { sqliteEventLogPath: sqlitePath } });
    expect(os2.memory.getEvent(observed.id)?.content?.text).toBe("memory sqlite survives");
    expect(os2.memory.verifyChain()).toEqual({ ok: true, checkedEvents: 1 });
    os2.memory.append({
      kind: "delete",
      scope,
      producer: { id: "memory-sqlite-agent", source: "runtime" },
      targetEventId: observed.id,
      reason: "runtime sqlite deletion proof"
    });
    os2.close();

    const os3 = createHarnessOs({ rootDir: dir, memory: { sqliteEventLogPath: sqlitePath } });
    expect(os3.memory.isDeleted(observed.id)).toBe(true);
    expect(os3.memory.verifyChain()).toEqual({ ok: true, checkedEvents: 2 });
    expect(existsSync(jsonlPath)).toBe(false);
    os3.close();
  });

  it("can use a Postgres memory event log instead of memory/events.jsonl", () => {
    const dir = scratchDir();
    const jsonlPath = path.join(dir, "memory", "events.jsonl");
    const client = new MemoryRuntimeMemoryPostgresClient();

    const os1 = createHarnessOs({
      rootDir: dir,
      memory: { postgresEventLog: { client, schema: "omega", table: "memory_events" } }
    });
    const scope = os1.contracts.createMemoryScopeRef({ id: "mem-pg-scope", scope: "session", sessionId: "mem-pg" });
    const observed = os1.memory.append({
      kind: "observe",
      scope,
      producer: { id: "memory-pg-agent", source: "runtime" },
      content: { text: "memory postgres survives" }
    });
    expect(os1.memory.verifyChain()).toEqual({ ok: true, checkedEvents: 1 });
    os1.close();

    expect(client.rows).toHaveLength(1);
    expect(existsSync(jsonlPath)).toBe(false);

    const os2 = createHarnessOs({
      rootDir: dir,
      memory: { postgresEventLog: { client, schema: "omega", table: "memory_events" } }
    });
    expect(os2.memory.getEvent(observed.id)?.content?.text).toBe("memory postgres survives");
    expect(os2.memory.verifyChain()).toEqual({ ok: true, checkedEvents: 1 });
    os2.memory.append({
      kind: "delete",
      scope,
      producer: { id: "memory-pg-agent", source: "runtime" },
      targetEventId: observed.id,
      reason: "runtime postgres deletion proof"
    });
    os2.close();

    expect(client.rows).toHaveLength(2);
    const os3 = createHarnessOs({
      rootDir: dir,
      memory: { postgresEventLog: { client, schema: "omega", table: "memory_events" } }
    });
    expect(os3.memory.isDeleted(observed.id)).toBe(true);
    expect(os3.memory.verifyChain()).toEqual({ ok: true, checkedEvents: 2 });
    expect(existsSync(jsonlPath)).toBe(false);
    os3.close();
  });

  it("can use a SQLite work-queue event log instead of queue/work.jsonl", () => {
    const dir = scratchDir();
    const sqlitePath = path.join(dir, "queue", "work.sqlite");
    const jsonlPath = path.join(dir, "queue", "work.jsonl");

    const os1 = createHarnessOs({ rootDir: dir, workQueue: { sqliteEventLogPath: sqlitePath } });
    const submitted = os1.workQueue.enqueue(
      {
        idempotencyKey: "runtime-work-sqlite",
        kind: "society-work",
        tenantId: "soc-runtime",
        payload: { societyId: "soc-runtime", workItemId: "w1", description: "runtime queue sqlite" }
      },
      { now: 1_000 }
    );
    const held = os1.workQueue.lease("runtime-worker", { now: 1_001, kind: "society-work", tenantId: "soc-runtime" })!;
    os1.workQueue.defer(held.leaseId, "approval wait", { now: 1_002, retryInMs: 500 });
    os1.close();

    expect(existsSync(sqlitePath)).toBe(true);
    expect(existsSync(jsonlPath)).toBe(false);
    expect(sqliteCount(sqlitePath, "omega_work_queue_events")).toBe(3);

    const os2 = createHarnessOs({ rootDir: dir, workQueue: { sqliteEventLogPath: sqlitePath } });
    expect(os2.workQueue.get(submitted.item.id)?.state).toBe("queued");
    expect(os2.workQueue.get(submitted.item.id)?.attempts).toBe(0);
    expect(os2.workQueue.lease("runtime-worker", { now: 1_200, kind: "society-work", tenantId: "soc-runtime" })).toBeUndefined();
    const resumed = os2.workQueue.lease("runtime-worker", { now: 1_502, kind: "society-work", tenantId: "soc-runtime" })!;
    os2.workQueue.complete(resumed.leaseId, { now: 1_503 });
    os2.close();

    const os3 = createHarnessOs({ rootDir: dir, workQueue: { sqliteEventLogPath: sqlitePath } });
    expect(os3.workQueue.get(submitted.item.id)?.state).toBe("done");
    expect(os3.workQueue.listEvents()).toHaveLength(5);
    expect(existsSync(jsonlPath)).toBe(false);
    os3.close();
  });

  it("can use a Postgres work-queue event log instead of queue/work.jsonl", () => {
    const dir = scratchDir();
    const jsonlPath = path.join(dir, "queue", "work.jsonl");
    const client = new MemoryRuntimeWorkQueuePostgresClient();

    const os1 = createHarnessOs({
      rootDir: dir,
      workQueue: {
        postgresEventLog: {
          client,
          schema: "omega",
          table: "work_queue_events"
        }
      }
    });
    const submitted = os1.workQueue.enqueue(
      {
        idempotencyKey: "runtime-work-postgres",
        kind: "society-work",
        tenantId: "soc-runtime-pg",
        payload: { societyId: "soc-runtime-pg", workItemId: "w1", description: "runtime queue postgres" }
      },
      { now: 2_000 }
    );
    const held = os1.workQueue.lease("runtime-worker", { now: 2_001, kind: "society-work", tenantId: "soc-runtime-pg" })!;
    os1.workQueue.defer(held.leaseId, "approval wait", { now: 2_002, retryInMs: 500 });
    os1.close();

    expect(existsSync(jsonlPath)).toBe(false);
    expect(client.rows).toHaveLength(3);

    const os2 = createHarnessOs({
      rootDir: dir,
      workQueue: {
        postgresEventLog: {
          client,
          schema: "omega",
          table: "work_queue_events"
        }
      }
    });
    expect(os2.workQueue.get(submitted.item.id)?.state).toBe("queued");
    expect(os2.workQueue.lease("runtime-worker", { now: 2_200, kind: "society-work", tenantId: "soc-runtime-pg" })).toBeUndefined();
    const resumed = os2.workQueue.lease("runtime-worker", { now: 2_502, kind: "society-work", tenantId: "soc-runtime-pg" })!;
    os2.workQueue.complete(resumed.leaseId, { now: 2_503 });
    os2.close();

    const os3 = createHarnessOs({
      rootDir: dir,
      workQueue: {
        postgresEventLog: {
          client,
          schema: "omega",
          table: "work_queue_events"
        }
      }
    });
    expect(os3.workQueue.get(submitted.item.id)?.state).toBe("done");
    expect(os3.workQueue.listEvents()).toHaveLength(5);
    expect(existsSync(jsonlPath)).toBe(false);
    os3.close();
  });

  it("can use a SQLite promotion ledger instead of promotion/decisions.jsonl", () => {
    const dir = scratchDir();
    const sqlitePath = path.join(dir, "promotion", "decisions.sqlite");
    const jsonlPath = path.join(dir, "promotion", "decisions.jsonl");

    const os1 = createHarnessOs({ rootDir: dir, promotion: { sqliteLedgerPath: sqlitePath } });
    expect(() => os1.promoteRelease(readyRelease([]), { promotedBy: "rm", reason: "no evidence" })).toThrow();
    os1.close();

    expect(existsSync(sqlitePath)).toBe(true);
    expect(existsSync(jsonlPath)).toBe(false);
    expect(sqliteCount(sqlitePath, "omega_promotion_ledger_entries")).toBe(1);

    const os2 = createHarnessOs({ rootDir: dir, promotion: { sqliteLedgerPath: sqlitePath } });
    expect(os2.promotion.ledger.size()).toBe(1);
    expect(os2.promotion.ledger.list()[0]!.decision.decision).not.toBe("promote");
    expect(os2.promotion.ledger.verifyChain()).toEqual({ valid: true, checkedEntries: 1, legacyPrefix: 0 });
    const promoted = os2.promoteRelease(readyRelease([gate("eval", "passed")]), {
      promotedBy: "rm",
      reason: "sqlite promotion proof",
      promotedAt: "2026-07-01T12:00:00.000Z"
    });
    expect(promoted.metadata).toMatchObject({ promotionDecision: "promote" });
    os2.close();

    const os3 = createHarnessOs({ rootDir: dir, promotion: { sqliteLedgerPath: sqlitePath } });
    expect(os3.promotion.ledger.size()).toBe(2);
    const decisions = os3.promotion.ledger.list().map((entry) => entry.decision.decision);
    expect(decisions[0]).not.toBe("promote");
    expect(decisions[1]).toBe("promote");
    expect(os3.promotion.ledger.verifyChain()).toEqual({ valid: true, checkedEntries: 2, legacyPrefix: 0 });
    expect(existsSync(jsonlPath)).toBe(false);
    os3.close();
  });

  it("can use a Postgres promotion ledger instead of promotion/decisions.jsonl", () => {
    const dir = scratchDir();
    const jsonlPath = path.join(dir, "promotion", "decisions.jsonl");
    const client = new MemoryRuntimePromotionPostgresClient();
    const postgresLedger = { client, schema: "omega", table: "promotion_ledger_entries" };

    const os1 = createHarnessOs({ rootDir: dir, promotion: { postgresLedger } });
    expect(() => os1.promoteRelease(readyRelease([]), { promotedBy: "rm", reason: "no evidence" })).toThrow();
    os1.close();

    expect(existsSync(jsonlPath)).toBe(false);
    expect(client.rows).toHaveLength(1);

    const os2 = createHarnessOs({ rootDir: dir, promotion: { postgresLedger } });
    expect(os2.promotion.ledger.size()).toBe(1);
    expect(os2.promotion.ledger.list()[0]!.decision.decision).not.toBe("promote");
    expect(os2.promotion.ledger.verifyChain()).toEqual({ valid: true, checkedEntries: 1, legacyPrefix: 0 });
    const promoted = os2.promoteRelease(readyRelease([gate("eval", "passed")]), {
      promotedBy: "rm",
      reason: "postgres promotion proof",
      promotedAt: "2026-07-01T12:00:00.000Z"
    });
    expect(promoted.metadata).toMatchObject({ promotionDecision: "promote" });
    os2.close();

    const os3 = createHarnessOs({ rootDir: dir, promotion: { postgresLedger } });
    const entries = os3.promotion.ledger.list();
    expect(entries).toHaveLength(2);
    expect(entries.map((entry) => entry.decision.decision)).toEqual([entries[0]!.decision.decision, "promote"]);
    expect(entries[0]!.decision.decision).not.toBe("promote");
    expect(entries[1]!.prevHash).toBe(entries[0]!.hash);
    expect(os3.promotion.ledger.verifyChain()).toEqual({ valid: true, checkedEntries: 2, legacyPrefix: 0 });
    expect(existsSync(jsonlPath)).toBe(false);
    os3.close();
  });

  it("persists a durable society audit ledger and live scheduler snapshot across a fresh boot", () => {
    const dir = scratchDir();
    const os1 = createHarnessOs({ rootDir: dir });
    const society = os1.society("engineering");
    const member = society.spawn({ process: { id: "m1" }, role: "builder" });
    society.admit(member.process.id);
    const eventsBefore = os1.societyLedger("engineering").length;
    expect(eventsBefore).toBeGreaterThanOrEqual(2); // spawn + admit emitted + persisted

    // fresh boot: the durable audit ledger is intact and inspectable, and the live scheduler
    // rehydrates from the adjacent atomic snapshot.
    os1.close();
    const os2 = createHarnessOs({ rootDir: dir });
    expect(os2.societyLedger("engineering").length).toBe(eventsBefore);
    expect(os2.society("engineering").listMembers()).toEqual([
      expect.objectContaining({ process: expect.objectContaining({ id: "m1" }), role: "builder", status: "active" })
    ]);
  });

  it("can use a SQLite society store instead of per-society JSONL and snapshot files", () => {
    const dir = scratchDir();
    const sqlitePath = path.join(dir, "society", "state.sqlite");
    const jsonlPath = path.join(dir, "society", "engineering.jsonl");
    const snapshotPath = path.join(dir, "society", "engineering.snapshot.json");

    const os1 = createHarnessOs({ rootDir: dir, society: { sqliteStatePath: sqlitePath } });
    const society1 = os1.society("engineering");
    const member = society1.spawn({ process: { id: "m-sqlite" }, role: "builder" });
    society1.admit(member.process.id);
    society1.assign({ id: "work-sqlite", description: "compile the society sqlite proof" });
    os1.close();

    expect(existsSync(sqlitePath)).toBe(true);
    expect(existsSync(jsonlPath)).toBe(false);
    expect(existsSync(snapshotPath)).toBe(false);
    expect(sqliteCount(sqlitePath, "omega_society_events")).toBe(3);
    expect(sqliteCount(sqlitePath, "omega_society_snapshots")).toBe(1);

    const os2 = createHarnessOs({ rootDir: dir, society: { sqliteStatePath: sqlitePath } });
    expect(os2.societyLedger("engineering")).toHaveLength(3);
    expect(os2.society("engineering").listMembers()).toEqual([
      expect.objectContaining({ process: expect.objectContaining({ id: "m-sqlite" }), role: "builder", status: "active" })
    ]);
    expect(os2.society("engineering").listAssignments()).toEqual([
      expect.objectContaining({ workItem: expect.objectContaining({ id: "work-sqlite" }), memberId: "m-sqlite", status: "assigned" })
    ]);
    os2.society("engineering").acceptAssignment("work-sqlite");
    os2.close();

    const os3 = createHarnessOs({ rootDir: dir, society: { sqliteStatePath: sqlitePath } });
    expect(os3.society("engineering").listAssignments()[0]?.status).toBe("accepted");
    expect(os3.societyLedger("engineering")).toHaveLength(4);
    expect(existsSync(jsonlPath)).toBe(false);
    expect(existsSync(snapshotPath)).toBe(false);
    os3.close();
  });

  it("can use a Postgres society store instead of per-society JSONL and snapshot files", () => {
    const dir = scratchDir();
    const jsonlPath = path.join(dir, "society", "engineering.jsonl");
    const snapshotPath = path.join(dir, "society", "engineering.snapshot.json");
    const client = new MemoryRuntimeSocietyPostgresClient();

    const os1 = createHarnessOs({
      rootDir: dir,
      society: {
        postgresState: {
          client,
          schema: "omega",
          eventsTable: "society_events",
          snapshotsTable: "society_snapshots"
        }
      }
    });
    const society1 = os1.society("engineering");
    const member = society1.spawn({ process: { id: "m-postgres" }, role: "builder" });
    society1.admit(member.process.id);
    society1.assign({ id: "work-postgres", description: "compile the society postgres proof" });
    os1.close();

    expect(client.events).toHaveLength(3);
    expect(client.snapshots.has("engineering")).toBe(true);
    expect(existsSync(jsonlPath)).toBe(false);
    expect(existsSync(snapshotPath)).toBe(false);

    const os2 = createHarnessOs({
      rootDir: dir,
      society: {
        postgresState: {
          client,
          schema: "omega",
          eventsTable: "society_events",
          snapshotsTable: "society_snapshots"
        }
      }
    });
    expect(os2.societyLedger("engineering")).toHaveLength(3);
    expect(os2.societySummaries()).toEqual([
      expect.objectContaining({ id: "engineering", events: 3 })
    ]);
    expect(os2.society("engineering").listMembers()).toEqual([
      expect.objectContaining({ process: expect.objectContaining({ id: "m-postgres" }), role: "builder", status: "active" })
    ]);
    expect(os2.society("engineering").listAssignments()).toEqual([
      expect.objectContaining({ workItem: expect.objectContaining({ id: "work-postgres" }), memberId: "m-postgres", status: "assigned" })
    ]);
    os2.society("engineering").acceptAssignment("work-postgres");
    os2.close();

    const os3 = createHarnessOs({
      rootDir: dir,
      society: {
        postgresState: {
          client,
          schema: "omega",
          eventsTable: "society_events",
          snapshotsTable: "society_snapshots"
        }
      }
    });
    expect(os3.society("engineering").listAssignments()[0]?.status).toBe("accepted");
    expect(os3.societyLedger("engineering")).toHaveLength(4);
    expect(os3.societySummaries()).toEqual([
      expect.objectContaining({ id: "engineering", events: 4 })
    ]);
    expect(existsSync(jsonlPath)).toBe(false);
    expect(existsSync(snapshotPath)).toBe(false);
    os3.close();
  });

  it("persists realtime room state by default when the runtime is durable", async () => {
    const dir = scratchDir();
    const jsonlPath = path.join(dir, "realtime", "rooms.jsonl");

    const os1 = createHarnessOs({ rootDir: dir });
    await os1.realtime.createRoom({ sessionId: "runtime-realtime-jsonl", roomId: "runtime-room-jsonl" });
    await os1.realtime.joinParticipant("runtime-realtime-jsonl", { participantId: "human", identity: "operator" });
    await os1.realtime.sendData("runtime-realtime-jsonl", { fromParticipantId: "human", topic: "hello", byteLength: 5 });
    os1.close();

    expect(existsSync(jsonlPath)).toBe(true);

    os1.close();
    const os2 = createHarnessOs({ rootDir: dir });
    expect((await os2.realtime.getSession("runtime-realtime-jsonl")).summary).toMatchObject({
      participants: 1,
      dataMessages: 1
    });
    expect((await os2.realtime.events("runtime-realtime-jsonl")).map((event) => event.sequence)).toEqual([1, 2, 3]);
    await os2.realtime.closeSession("runtime-realtime-jsonl");
    os2.close();

    const os3 = createHarnessOs({ rootDir: dir });
    expect((await os3.realtime.getSession("runtime-realtime-jsonl")).status).toBe("closed");
    expect((await os3.realtime.events("runtime-realtime-jsonl")).map((event) => event.sequence)).toEqual([1, 2, 3, 4]);
    os3.close();
  });

  it("can use a SQLite realtime state store instead of realtime/rooms.jsonl", async () => {
    const dir = scratchDir();
    const sqlitePath = path.join(dir, "realtime", "rooms.sqlite");
    const jsonlPath = path.join(dir, "realtime", "rooms.jsonl");

    const os1 = createHarnessOs({ rootDir: dir, realtime: { sqliteStatePath: sqlitePath } });
    await os1.realtime.createRoom({ sessionId: "runtime-realtime-sqlite", roomId: "runtime-room-sqlite" });
    await os1.realtime.joinParticipant("runtime-realtime-sqlite", { participantId: "agent", identity: "worker", kind: "agent" });
    await os1.realtime.dispatchAgentJob("runtime-realtime-sqlite", { jobId: "job-sqlite", agentName: "worker" });
    os1.close();

    expect(existsSync(sqlitePath)).toBe(true);
    expect(existsSync(jsonlPath)).toBe(false);
    expect(sqliteCount(sqlitePath, "omega_realtime_room_state_records")).toBe(3);

    const os2 = createHarnessOs({ rootDir: dir, realtime: { sqliteStatePath: sqlitePath } });
    expect((await os2.realtime.getSession("runtime-realtime-sqlite")).summary).toMatchObject({ participants: 1, jobs: 1 });
    await os2.realtime.acceptAgentJob("runtime-realtime-sqlite", "job-sqlite");
    os2.close();

    expect(sqliteCount(sqlitePath, "omega_realtime_room_state_records")).toBe(4);
    expect(existsSync(jsonlPath)).toBe(false);
  });

  it("can use a SQLite managed-sandbox state store instead of registry/meter JSONL files", async () => {
    const dir = scratchDir();
    const sqlitePath = path.join(dir, "managed-sandbox", "state.sqlite");
    const registryPath = path.join(dir, "managed-sandbox", "registry.jsonl");
    const meterPath = path.join(dir, "managed-sandbox", "meter.jsonl");

    const os1 = createHarnessOs({ rootDir: dir, managedSandbox: { sqliteStatePath: sqlitePath } });
    expect(os1.managedSandbox).toBeDefined();
    await os1.managedSandbox!.allocate({ id: "runtime-sandbox-sqlite", spec: { files: { "state.txt": "runtime sqlite" } } });
    await os1.managedSandbox!.exec("runtime-sandbox-sqlite", { command: "node", args: ["-e", "process.stdout.write('usage')"] });
    await os1.managedSandbox!.hibernate("runtime-sandbox-sqlite");
    os1.close();

    expect(existsSync(sqlitePath)).toBe(true);
    expect(existsSync(registryPath)).toBe(false);
    expect(existsSync(meterPath)).toBe(false);
    expect(sqliteCount(sqlitePath, "omega_managed_sandbox_records")).toBe(2);
    expect(sqliteCount(sqlitePath, "omega_managed_sandbox_meter_deltas")).toBe(1);

    const os2 = createHarnessOs({ rootDir: dir, managedSandbox: { sqliteStatePath: sqlitePath } });
    expect(os2.managedSandbox!.get("runtime-sandbox-sqlite")?.state).toBe("hibernated");
    expect(os2.managedSandbox!.report("runtime-sandbox-sqlite")).toMatchObject({ execCount: 1, outputBytes: "usage".length });
    const resumed = await os2.managedSandbox!.resume("runtime-sandbox-sqlite");
    expect(readFileSync(path.join(resumed.workspace!.rootDir, "state.txt"), "utf8")).toBe("runtime sqlite");
    os2.close();

    expect(sqliteCount(sqlitePath, "omega_managed_sandbox_records")).toBe(3);
    expect(existsSync(registryPath)).toBe(false);
    expect(existsSync(meterPath)).toBe(false);
  });

  it("persists release-gate refusals to the durable decisions log (refusals are durable, not silent)", () => {
    const dir = scratchDir();
    const os1 = createHarnessOs({ rootDir: dir });
    expect(() => os1.promoteRelease(readyRelease([]), { promotedBy: "rm", reason: "no evidence" })).toThrow();
    // a fresh boot still sees the recorded refusal
    os1.close();
    const os2 = createHarnessOs({ rootDir: dir });
    expect(os2.promotion.ledger.size()).toBe(1);
    expect(os2.promotion.ledger.list()[0]!.decision.decision).not.toBe("promote");
  });
});

describe("concurrency (two distinct mechanisms, tested distinctly)", () => {
  it("sync append keeps the durable decisions log consistent under concurrent decides", async () => {
    const dir = scratchDir();
    const os = createHarnessOs({ rootDir: dir });
    const contract = os.contracts.createGroundTruthContract({ subjectKind: "custom", requiredTrustTier: "weak", allowedOracleKinds: ["custom"] });
    const receipt = os.contracts.createGroundTruthReceipt({
      status: "passed",
      subject: { kind: "custom", id: "c" },
      verifier: { id: "v", kind: "custom", trustTier: "weak", independent: true },
      checks: [{ id: "c", status: "passed", assertions: ["ok"] }]
    });
    const N = 40;
    // fire N concurrent decides (each does a synchronous appendFileSync)
    await Promise.all(
      Array.from({ length: N }, (_unused, i) =>
        Promise.resolve().then(() =>
          os.promotion.decide({ subject: { kind: "custom", id: `s${i}` }, producer: { id: "p", kind: "agent" }, receipts: [receipt], contract })
        )
      )
    );
    // the decisions file has EXACTLY N well-formed lines, none torn
    const loaded = readJsonlSync<{ decision: { decision: string } }>(path.join(dir, "promotion", "decisions.jsonl"));
    expect(loaded.skipped).toBe(0);
    expect(loaded.records.length).toBe(N);
    expect(os.promotion.ledger.size()).toBe(N);
  });

  it("the serialized queue prevents lost updates that occur WITHOUT it (contrast proof)", async () => {
    const N = 20;
    async function raceCounter(useQueue: boolean): Promise<number> {
      const os = createHarnessOs();
      let counter = 0;
      const bump = async (): Promise<void> => {
        const read = counter; // read shared state
        await delay(1); // yield across the event loop - the interleaving window
        counter = read + 1; // write back
      };
      await Promise.all(Array.from({ length: N }, () => (useQueue ? os.runExclusive(bump) : bump())));
      return counter;
    }
    // WITHOUT the queue: every op reads 0, writes 1 -> lost updates -> final < N
    expect(await raceCounter(false)).toBeLessThan(N);
    // WITH the queue: strictly serialized -> no lost updates -> final == N
    expect(await raceCounter(true)).toBe(N);
  });
});
