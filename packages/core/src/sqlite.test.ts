import { mkdtemp } from "node:fs/promises";
import { existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  authorizeOmegaOperation,
  InMemoryMemoryStore,
  type MemorySelector,
  DurableRunClaimError,
  SqliteDurableRunStore,
  SqliteLearningStore,
  SqliteMemoryStore,
  SqliteOmegaAuditLogStore,
  type AgentSpec,
  type LearningItem,
  type MemoryRecord,
  type OmegaAccessPolicy
} from "./index.js";

// ---------------------------------------------------------------------------
// sqlite.ts is a durability-critical, node:sqlite-backed storage backend (3036
// LOC, previously 0 tests). These tests exercise the highest-risk persisted
// paths NOT already covered by sqlite-run-stores.test.ts / audit-log-store.test.ts
// / durable-task-journal-store.test.ts:
//   - SqliteMemoryStore: write→read round-trips exact persisted values; the
//     documented org-scope FAIL-CLOSED tenant-isolation invariant holds through
//     the persisted org_id column; restoreSnapshot atomicity; delete negative.
//   - SqliteLearningStore: capture/list round-trip + upsert IDEMPOTENCY (update
//     overwrites the row, never duplicates) + delete-not-found negative.
//   - SqliteOmegaAuditLogStore: append-only ledger whose append-position index
//     CONTINUES across a fresh instance on the same DB file (the documented
//     cross-instance sequence invariant) + get-not-found negative.
//   - openDatabase / setupMemorySchema: the idempotent org_id ALTER TABLE
//     migration applies cleanly on a brand-new DB (CREATE already has the column)
//     AND when reopening an existing file, without leaving migration copies behind.
//   - SqliteDurableRunStore.claim: status-guard atomicity for a terminal run.
//
// All deterministic, no model spend, no docker, never touches .omega/.
// ---------------------------------------------------------------------------

const MEMORY = ":memory:";

const tracked: Array<{ close(): void }> = [];
function track<T extends { close(): void }>(store: T): T {
  tracked.push(store);
  return store;
}
afterEach(() => {
  while (tracked.length > 0) {
    try {
      tracked.pop()?.close();
    } catch {
      // already closed in-test
    }
  }
});

async function tempDbPath(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  return path.join(dir, "store.sqlite");
}

function createLegacyMemoryDb(dbPath: string): DatabaseSync {
  const raw = new DatabaseSync(dbPath);
  raw.exec(`
    CREATE TABLE omega_memory (
      id TEXT PRIMARY KEY,
      kind TEXT,
      scope TEXT NOT NULL,
      owner_id TEXT,
      workspace_id TEXT,
      agent_id TEXT,
      session_id TEXT,
      content TEXT NOT NULL,
      tags_json TEXT NOT NULL,
      importance REAL NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      metadata_json TEXT
    ) STRICT;
    CREATE TABLE omega_memory_operations (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      created_at TEXT NOT NULL,
      actor_agent_id TEXT,
      actor_user_id TEXT,
      memory_id TEXT,
      block_id TEXT,
      link_id TEXT,
      before_json TEXT,
      after_json TEXT,
      metadata_json TEXT
    ) STRICT;
    INSERT INTO omega_memory (id, kind, scope, content, tags_json, importance, created_at, updated_at)
      VALUES ('legacy-1', 'semantic', 'org', 'legacy memory survives migration', '[]', 0.5, '2026-12-19T00:00:00.000Z', '2026-12-19T00:00:00.000Z');
  `);
  return raw;
}

const policy: OmegaAccessPolicy = {
  roles: [{ role: "admin", grants: [{ resource: "*", actions: ["*"] }] }],
  defaultDecision: "deny"
};
function allow(principalId = "admin-1", action = "promote", resource = "release") {
  return authorizeOmegaOperation({ id: principalId, roles: ["admin"] }, { action, resource }, policy);
}
function deny(principalId = "viewer-1", action = "promote", resource = "release") {
  return authorizeOmegaOperation({ id: principalId, roles: ["viewer"] }, { action, resource }, policy);
}

const agent: AgentSpec = {
  id: "sqlite-test-agent",
  name: "SQLite Test Agent",
  instructions: "Durability work.",
  model: "echo"
};

describe("SqliteMemoryStore durability", () => {
  it("round-trips a put through to list/search with exact persisted field values", async () => {
    const store = track(await SqliteMemoryStore.open(MEMORY));
    const saved = await store.put({
      scope: "agent",
      kind: "semantic",
      agentId: "agent-1",
      content: "deployment rollback procedure for the payments service",
      tags: ["ops", "rollback"],
      importance: 0.75,
      metadata: { source: "runbook", revision: 7 }
    });

    expect(saved.id).toMatch(/^mem/);
    expect(saved.createdAt).toBe(saved.updatedAt);

    // list returns the durably-persisted row, reconstructed from columns + JSON.
    const listed = await store.list("agent");
    expect(listed).toHaveLength(1);
    const row = listed[0]!;
    expect(row.id).toBe(saved.id);
    expect(row.scope).toBe("agent");
    expect(row.kind).toBe("semantic");
    expect(row.agentId).toBe("agent-1");
    expect(row.content).toBe("deployment rollback procedure for the payments service");
    expect(row.tags).toEqual(["ops", "rollback"]); // tags_json survived the trip
    expect(row.importance).toBeCloseTo(0.75, 10); // REAL column round-trips exactly
    expect(row.metadata).toEqual({ source: "runbook", revision: 7 }); // metadata_json survived

    // search reconstructs from the same persisted rows.
    // Agent-scoped recall is FAIL-CLOSED on `agentId`, exactly as org-scoped recall is on `orgId`
    // (asserted two tests down). A search that omits it recalls nothing by design, so the query has to
    // carry the same binding the record was written under.
    const hits = await store.search({ text: "rollback procedure", scopes: ["agent"], agentId: "agent-1" });
    expect(hits.map((h) => h.record.id)).toContain(saved.id);
  });

  it("ENFORCES org-scope fail-closed tenant isolation across the persisted org_id column", async () => {
    const store = track(await SqliteMemoryStore.open(MEMORY));
    const shared = "incident escalation policy for tenant outage";
    const orgA = await store.put({
      scope: "org",
      orgId: "org-aaa",
      content: shared,
      tags: [],
      importance: 0.5
    });
    await store.put({
      scope: "org",
      orgId: "org-bbb",
      content: shared,
      tags: [],
      importance: 0.5
    });

    // A query carrying org-aaa sees ONLY org-aaa's record.
    const aaaHits = await store.search({ text: "incident escalation policy", scopes: ["org"], orgId: "org-aaa" });
    expect(aaaHits.map((h) => h.record.orgId)).toEqual(["org-aaa"]);
    expect(aaaHits.map((h) => h.record.id)).toEqual([orgA.id]);

    // A query that DROPS the orgId recalls NOTHING org-scoped (fail-closed, never
    // leaks another tenant's memory). This is the documented invariant.
    const noOrgHits = await store.search({ text: "incident escalation policy", scopes: ["org"] });
    expect(noOrgHits).toHaveLength(0);

    // A query for a tenant that has no records also sees nothing — not a fallthrough.
    const ghostHits = await store.search({ text: "incident escalation policy", scopes: ["org"], orgId: "org-ccc" });
    expect(ghostHits).toHaveLength(0);
  });

  it("delete returns false for a missing id (negative) and true once present", async () => {
    const store = track(await SqliteMemoryStore.open(MEMORY));
    expect(await store.delete("mem-does-not-exist")).toBe(false);

    const saved = await store.put({ scope: "agent", agentId: "agent-1", content: "ephemeral note", tags: [], importance: 0.1 });
    expect(await store.delete(saved.id)).toBe(true);
    expect(await store.list("agent")).toHaveLength(0);
    // Deleting again is idempotent-negative: already gone ⇒ false.
    expect(await store.delete(saved.id)).toBe(false);
  });

  it("restoreSnapshot is atomic: a wipe+reinsert replaces the live set exactly", async () => {
    const store = track(await SqliteMemoryStore.open(MEMORY));
    const keep = await store.put({ scope: "agent", agentId: "agent-1", content: "alpha keep", tags: ["a"], importance: 0.3 });
    const bundle = await store.exportSnapshot();

    // Mutate AFTER the snapshot: add a record that must NOT survive the restore.
    const transient = await store.put({ scope: "agent", agentId: "agent-1", content: "beta transient", tags: ["b"], importance: 0.4 });
    expect((await store.list("agent")).map((r) => r.id).sort()).toEqual([keep.id, transient.id].sort());

    await store.restoreSnapshot(bundle);

    const afterIds = (await store.list()).map((r) => r.id);
    expect(afterIds).toContain(keep.id); // snapshot member restored
    expect(afterIds).not.toContain(transient.id); // post-snapshot mutation wiped
  });
});

describe("SqliteMemoryStore retrieval legs", () => {
  const corpus = [
    "the weekly report covers the report on reports",
    "the weekly report was filed late again",
    "xenolith brecciation noted in the weekly report",
    "lunch menu for the week"
  ];
  const query = { text: "weekly report xenolith", scopes: ["global" as const], limit: 4 };

  async function seeded<T extends { restoreSnapshot(bundle: never): Promise<unknown> }>(store: T, bundle: unknown): Promise<T> {
    await store.restoreSnapshot(bundle as never);
    return store;
  }

  it("takes the BM25 leg and ranks exactly as InMemoryMemoryStore does with it", async () => {
    const scratch = new InMemoryMemoryStore({ embedder: null, lexical: null });
    for (const content of corpus) {
      await scratch.put({ scope: "global", content, tags: [], importance: 0.5 });
    }
    const bundle = await scratch.exportSnapshot();
    const reference = await seeded(new InMemoryMemoryStore({ embedder: null, lexical: true }), bundle);
    const keywordOnly = await seeded(new InMemoryMemoryStore({ embedder: null, lexical: null }), bundle);
    const expected = await reference.search(query);
    // The instrument: on this corpus the leg changes the result, so a store that drops it cannot match.
    expect(JSON.stringify(await keywordOnly.search(query))).not.toBe(JSON.stringify(expected));

    const sqlite = track(await SqliteMemoryStore.open(MEMORY, { lexical: true }));
    await sqlite.restoreSnapshot(bundle);
    expect(JSON.stringify(await sqlite.search(query))).toBe(JSON.stringify(expected));
    // Omitted keeps the default (off): the store ranks as it always did.
    const plain = track(await SqliteMemoryStore.open(MEMORY));
    await plain.restoreSnapshot(bundle);
    expect(JSON.stringify(await plain.search(query))).toBe(JSON.stringify(await keywordOnly.search(query)));
  });

  it("runs answer-time selection with its selector when a search asks for it", async () => {
    let calls = 0;
    const selector: MemorySelector = {
      id: "last-candidate",
      async select(request) {
        calls += 1;
        return { text: request.candidates[request.candidates.length - 1]!.id };
      }
    };
    const store = track(await SqliteMemoryStore.open(MEMORY, { selector }));
    for (const content of corpus) {
      await store.put({ scope: "global", content, tags: [], importance: 0.5 });
    }
    const unselected = await store.search({ ...query, limit: 1 });
    expect(calls).toBe(0);
    const selected = await store.search({ ...query, limit: 1, retrieval: { answerTimeSelection: true } });
    expect(calls).toBe(1);
    expect(selected).toHaveLength(1);
    expect(selected[0]!.record.id).not.toBe(unselected[0]!.record.id);
    expect(selected[0]!.selection?.selector).toBe("last-candidate");
  });
});

describe("SqliteLearningStore durability", () => {
  function learning(overrides: Partial<LearningItem> = {}): Omit<LearningItem, "id" | "createdAt" | "updatedAt"> {
    return {
      agentId: "agent-1",
      scope: "agent",
      status: "candidate",
      content: "prefer retrying transient 503s with backoff",
      confidence: 0.6,
      evidenceCount: 1,
      tags: ["reliability"],
      metadata: { signal: "tool_failure" },
      ...overrides
    };
  }

  it("captures and lists with exact persisted values (incl. REAL confidence column)", async () => {
    const store = track(await SqliteLearningStore.open(MEMORY));
    const item = await store.capture(learning());
    expect(item.id).toMatch(/^learn/);

    const listed = await store.list("agent-1");
    expect(listed).toHaveLength(1);
    const row = listed[0]!;
    expect(row.id).toBe(item.id);
    expect(row.agentId).toBe("agent-1");
    expect(row.status).toBe("candidate");
    expect(row.content).toBe("prefer retrying transient 503s with backoff");
    expect(row.confidence).toBeCloseTo(0.6, 10);
    expect(row.evidenceCount).toBe(1);
    expect(row.tags).toEqual(["reliability"]);
    expect(row.metadata).toEqual({ signal: "tool_failure" });

    // Filtering by a different agent returns nothing (negative).
    expect(await store.list("agent-unknown")).toHaveLength(0);
  });

  it("update is an UPSERT keyed by id: it overwrites the row, never duplicates", async () => {
    const store = track(await SqliteLearningStore.open(MEMORY));
    const captured = await store.capture(learning());

    const promoted = await store.update({
      ...captured,
      status: "promoted",
      confidence: 0.95,
      evidenceCount: 5
    });

    const listed = await store.list("agent-1");
    expect(listed).toHaveLength(1); // ON CONFLICT(id) UPDATE — no second row
    expect(listed[0]!.id).toBe(captured.id);
    expect(listed[0]!.status).toBe("promoted");
    expect(listed[0]!.confidence).toBeCloseTo(0.95, 10);
    expect(listed[0]!.evidenceCount).toBe(5);
    expect(promoted.updatedAt >= captured.updatedAt).toBe(true);
  });

  it("delete returns false for an unknown id (negative) and true for a present one", async () => {
    const store = track(await SqliteLearningStore.open(MEMORY));
    expect(await store.delete("learn-missing")).toBe(false);
    const item = await store.capture(learning());
    expect(await store.delete(item.id)).toBe(true);
    expect(await store.list("agent-1")).toHaveLength(0);
    expect(await store.delete(item.id)).toBe(false);
  });
});

describe("SqliteOmegaAuditLogStore durability", () => {
  it("get returns undefined for a missing entry (negative) and resolves a present one", async () => {
    const store = track(await SqliteOmegaAuditLogStore.open(MEMORY));
    const entry = await store.record(allow(), { recordedAt: "2026-06-02T00:00:00.000Z" });
    expect((await store.get(entry.entryId))?.authorization.decision).toBe("allow");
    expect(await store.get("entry-does-not-exist")).toBeUndefined();
  });

  it("is append-only: identical decisions become distinct persisted entries (no fingerprint dedup)", async () => {
    const store = track(await SqliteOmegaAuditLogStore.open(MEMORY));
    const a = await store.record(allow(), { recordedAt: "2026-06-02T00:00:00.000Z" });
    const b = await store.record(allow(), { recordedAt: "2026-06-02T00:00:02.000Z" });
    expect(a.entryId).not.toBe(b.entryId); // index advanced ⇒ distinct id
    expect(a.authorization.fingerprint).toBe(b.authorization.fingerprint); // same decision
    expect((await store.list()).length).toBe(2);
  });

  it("a FRESH instance on the same DB file CONTINUES the ledger sequence (cross-instance durability)", async () => {
    const dbPath = await tempDbPath("omega-sqlite-audit-");
    const writer = track(await SqliteOmegaAuditLogStore.open(dbPath));
    const first = await writer.record(allow("admin-1"), { recordedAt: "2026-06-02T00:00:00.000Z" });
    const second = await writer.record(deny("viewer-1"), { recordedAt: "2026-06-02T00:00:01.000Z" });
    writer.close();
    tracked.pop();

    // Reopen: the append-position index is recomputed from the persisted row count,
    // so the next entry does not collide with the first instance's ids.
    const reopened = track(await SqliteOmegaAuditLogStore.open(dbPath));
    const third = await reopened.record(allow("admin-1"), { recordedAt: "2026-06-02T00:00:02.000Z" });

    const all = await reopened.list();
    expect(all.length).toBe(3); // two persisted + one new — none lost on reopen
    const ids = all.map((e) => e.entryId);
    expect(new Set(ids).size).toBe(3); // continued sequence ⇒ no id collision
    expect(ids).toContain(first.entryId);
    expect(ids).toContain(second.entryId);
    expect(ids).toContain(third.entryId);

    // Persisted authorization payloads (JSON column) survived the reopen.
    const reloadedFirst = await reopened.get(first.entryId);
    expect(reloadedFirst?.authorization.decision).toBe("allow");
    expect(reloadedFirst?.authorization.principalId).toBe("admin-1");
    expect((await reopened.get(second.entryId))?.authorization.decision).toBe("deny");
  });
});

describe("SqliteMemoryStore rows with a scope outside the six names", () => {
  // An earlier release stored any scope string. isMemoryRecord now requires a MemoryScope, and this
  // store filters every read through it, so such a row drops out of list(), search() and snapshot
  // exports. It stays in the table, and nothing reports it (FileMemoryStore has loadReport(); this
  // store has no equivalent). Pinned so the docs that say so stay true.
  it("leaves the row out of list, search and exportSnapshot without an error, and keeps it in the table", async () => {
    const dbPath = await tempDbPath("omega-sqlite-custom-scope-");
    const writer = track(await SqliteMemoryStore.open(dbPath));
    const kept = await writer.put({ scope: "global", content: "team lunch is on friday", tags: [], importance: 0.5 });
    const legacy = await writer.put({ scope: "global", content: "team standup is at ten", tags: [], importance: 0.5 });
    writer.close();
    tracked.pop();

    const raw = new DatabaseSync(dbPath);
    raw
      .prepare("UPDATE omega_memory SET scope = 'team', record_json = json_set(record_json, '$.scope', 'team') WHERE id = ?")
      .run(legacy.id);
    raw.close();

    const store = track(await SqliteMemoryStore.open(dbPath));
    expect((await store.list()).map((record) => record.id)).toEqual([kept.id]);
    expect(await store.search({ text: "team standup", scopes: ["team" as never] })).toEqual([]);
    expect((await store.exportSnapshot()).records.map((record) => record.id)).toEqual([kept.id]);

    const check = new DatabaseSync(dbPath);
    const row = check.prepare("SELECT scope FROM omega_memory WHERE id = ?").get(legacy.id) as { scope: string } | undefined;
    check.close();
    expect(row?.scope).toBe("team");
  });
});

describe("openDatabase schema + migration", () => {
  it("upgrades the legacy memory schema transactionally without copying sensitive rows", async () => {
    const dbPath = await tempDbPath("omega-sqlite-legacy-");
    const raw = createLegacyMemoryDb(dbPath);
    raw.close();

    const store = track(await SqliteMemoryStore.open(dbPath));
    expect(await store.list()).toEqual([expect.objectContaining({ id: "legacy-1", content: "legacy memory survives migration" })]);
    store.close();
    tracked.pop();

    const check = new DatabaseSync(dbPath);
    const columns = check.prepare("PRAGMA table_info(omega_memory)").all() as Array<{ name: string }>;
    const operations = check.prepare("PRAGMA table_info(omega_memory_operations)").all() as Array<{ name: string }>;
    const version = check.prepare("PRAGMA user_version").get() as { user_version: number };
    check.close();
    expect(columns.map((column) => column.name)).toEqual(expect.arrayContaining(["org_id", "record_json"]));
    expect(operations.map((column) => column.name)).toEqual(expect.arrayContaining(["restore_carried", "logged_org"]));
    expect(version.user_version).toBe(4);
    // Migrations are transactional; they must not create a plaintext copy of the memory file.
    expect(existsSync(`${dbPath}.pre-migration`)).toBe(false);
  });

  it("fails closed on a locked legacy file without creating a migration copy", async () => {
    const dbPath = await tempDbPath("omega-sqlite-locked-");
    const raw = createLegacyMemoryDb(dbPath);
    raw.exec("BEGIN IMMEDIATE;");

    await expect(SqliteMemoryStore.open(dbPath, { timeoutMs: 0 })).rejects.toThrow(/database is locked|SQLITE_BUSY/i);
    expect(existsSync(`${dbPath}.pre-migration`)).toBe(false);
    raw.exec("ROLLBACK;");
    raw.close();

    const check = new DatabaseSync(dbPath);
    const columns = check.prepare("PRAGMA table_info(omega_memory)").all() as Array<{ name: string }>;
    check.close();
    expect(columns.map((column) => column.name)).not.toContain("org_id");
  });

  it("leaves the source unchanged when a migration version is unsupported", async () => {
    const dbPath = await tempDbPath("omega-sqlite-fail-closed-");
    const raw = createLegacyMemoryDb(dbPath);
    raw.exec("PRAGMA user_version = 99;");
    raw.close();
    await expect(SqliteMemoryStore.open(dbPath)).rejects.toThrow(/Unsupported omega memory schema version: 99/);
    expect(existsSync(`${dbPath}.pre-migration`)).toBe(false);

    const check = new DatabaseSync(dbPath);
    const columns = check.prepare("PRAGMA table_info(omega_memory)").all() as Array<{ name: string }>;
    const version = check.prepare("PRAGMA user_version").get() as { user_version: number };
    const legacy = check.prepare("SELECT content FROM omega_memory WHERE id = ?").get("legacy-1") as { content: string };
    check.close();
    expect(columns.map((column) => column.name)).not.toContain("org_id");
    expect(version.user_version).toBe(99);
    expect(legacy.content).toBe("legacy memory survives migration");
  });

  it("removes a stale pre-migration snapshot without exposing its contents", async () => {
    const dbPath = await tempDbPath("omega-sqlite-stale-backup-");
    const store = track(await SqliteMemoryStore.open(dbPath));
    store.close();
    tracked.pop();
    writeFileSync(`${dbPath}.pre-migration`, "erased memory must not remain in a legacy snapshot");

    const reopened = track(await SqliteMemoryStore.open(dbPath));
    reopened.close();
    tracked.pop();
    expect(existsSync(`${dbPath}.pre-migration`)).toBe(false);
  });

  it("repairs missing additive columns even when the schema version already claims to be current", async () => {
    const dbPath = await tempDbPath("omega-sqlite-incomplete-current-");
    const raw = createLegacyMemoryDb(dbPath);
    raw.exec("PRAGMA user_version = 4;");
    raw.close();

    const store = track(await SqliteMemoryStore.open(dbPath));
    expect(await store.list()).toEqual([expect.objectContaining({ id: "legacy-1", content: "legacy memory survives migration" })]);
    store.close();
    tracked.pop();

    const check = new DatabaseSync(dbPath);
    const columns = check.prepare("PRAGMA table_info(omega_memory)").all() as Array<{ name: string }>;
    const operations = check.prepare("PRAGMA table_info(omega_memory_operations)").all() as Array<{ name: string }>;
    check.close();
    expect(columns.map((column) => column.name)).toEqual(expect.arrayContaining(["org_id", "record_json"]));
    expect(operations.map((column) => column.name)).toEqual(expect.arrayContaining(["restore_carried", "logged_org"]));
    expect(existsSync(`${dbPath}.pre-migration`)).toBe(false);
  });

  it("recreates memory indexes missing from an older unversioned store", async () => {
    const dbPath = await tempDbPath("omega-sqlite-missing-indexes-");
    const first = track(await SqliteMemoryStore.open(dbPath));
    await first.put({ scope: "global", content: "indexed memory survives reopen", tags: [], importance: 0.5 });
    first.close();
    tracked.pop();

    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      PRAGMA user_version = 0;
      DROP INDEX omega_memory_scope_session_idx;
      DROP INDEX omega_memory_meta_source_session_idx;
      DROP INDEX omega_memory_session_digest_idx;
    `);
    raw.close();

    const reopened = track(await SqliteMemoryStore.open(dbPath));
    expect(await reopened.list()).toEqual([expect.objectContaining({ content: "indexed memory survives reopen" })]);
    reopened.close();
    tracked.pop();

    const check = new DatabaseSync(dbPath);
    const indexes = check.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name IN (?, ?, ?) ORDER BY name")
      .all("omega_memory_meta_source_session_idx", "omega_memory_scope_session_idx", "omega_memory_session_digest_idx") as Array<{ name: string }>;
    check.close();
    expect(indexes.map((index) => index.name)).toEqual([
      "omega_memory_meta_source_session_idx",
      "omega_memory_scope_session_idx",
      "omega_memory_session_digest_idx"
    ]);
  });

  it("applies the idempotent org_id ALTER TABLE backfill on a fresh DB AND on reopen", async () => {
    // Fresh on-disk DB: CREATE TABLE already declares every current column, so
    // the versioned migration sees exact duplicate-column errors and ignores only
    // those expected backfills. Reopening remains idempotent and keeps the data.
    const dbPath = await tempDbPath("omega-sqlite-migrate-");
    const first = track(await SqliteMemoryStore.open(dbPath));
    const saved = await first.put({
      scope: "org",
      orgId: "org-migrate",
      content: "org scoped value across the migration boundary",
      tags: ["t"],
      importance: 0.42
    });
    first.close();
    tracked.pop();

    // Reopen the SAME file — setupMemorySchema + the ALTER backfill run again.
    const reopened = track(await SqliteMemoryStore.open(dbPath));
    const recalled = await reopened.search({
      text: "org scoped value",
      scopes: ["org"],
      orgId: "org-migrate"
    });
    expect(recalled.map((h) => h.record.id)).toEqual([saved.id]); // org_id column survived + isolation still enforced
    expect(recalled[0]!.record.importance).toBeCloseTo(0.42, 10);
  });
});

describe("SqliteDurableRunStore claim atomicity", () => {
  it("create→get round-trips the whole run payload; get of an unknown id is undefined (negative)", async () => {
    const store = track(await SqliteDurableRunStore.open(MEMORY));
    const created = await store.create({ agent, input: { input: "claim me" } });
    expect(created.status).toBe("queued");

    const fetched = await store.get(created.id);
    expect(fetched?.id).toBe(created.id);
    expect(fetched?.agent.id).toBe(agent.id); // nested AgentSpec survived JSON round-trip
    expect(fetched?.input).toEqual({ input: "claim me" });
    expect(fetched?.checkpoints).toEqual([]);

    expect(await store.get("durable_run-missing")).toBeUndefined();
  });

  it("claim rejects a terminal run with DurableRunClaimError and does NOT mutate it (status-guard atomicity)", async () => {
    const store = track(await SqliteDurableRunStore.open(MEMORY));
    const created = await store.create({ agent, input: { input: "finish then claim" } });
    const done = await store.update(created.id, { status: "succeeded", endedAt: "2026-06-02T00:00:05.000Z" });
    expect(done.status).toBe("succeeded");

    await expect(store.claim(created.id, { metadata: { workerId: "w-1" } })).rejects.toBeInstanceOf(DurableRunClaimError);

    // The guard threw INSIDE the transaction body before saveRecord, so the
    // persisted run is unchanged: still succeeded, no worker metadata leaked in.
    const after = await store.get(created.id);
    expect(after?.status).toBe("succeeded");
    expect(after?.metadata?.workerId).toBeUndefined();
    expect(after?.endedAt).toBe("2026-06-02T00:00:05.000Z");
  });

  it("claim transitions a queued run exactly once and persists the patch", async () => {
    const store = track(await SqliteDurableRunStore.open(MEMORY));
    const created = await store.create({ agent, input: { input: "queued work" } });
    const result = await store.claim(created.id, { status: "running", metadata: { workerId: "w-9" } });

    expect(result.previous.status).toBe("queued");
    expect(result.claimed.status).toBe("running");
    const reloaded = await store.get(created.id);
    expect(reloaded?.status).toBe("running");
    expect(reloaded?.metadata?.workerId).toBe("w-9");
  });
});
