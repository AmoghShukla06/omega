import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteMemoryStore } from "./sqlite.js";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as {
  DatabaseSync: new (
    dbPath: string,
  ) => {
    exec(sql: string): void;
    prepare(sql: string): {
      run(...params: unknown[]): unknown;
      all(...params: unknown[]): Array<Record<string, unknown>>;
    };
    close(): void;
  };
};

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe("SqliteMemoryStore indexed session record lookup", () => {
  it("retrieves matching session records (top-level and metadata.sessionId) in O(session) time over 5,000 rows", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-sqlite-sess-"));
    dirs.push(dir);
    const dbPath = path.join(dir, "mem.db");

    // Initialize schema and indexes via SqliteMemoryStore, then seed 5,000 background rows in one transaction.
    const initStore = await SqliteMemoryStore.open(dbPath);
    initStore.close();

    const db = new DatabaseSync(dbPath);
    try {
      const insert = db.prepare(
        "INSERT INTO omega_memory (" +
          "id, kind, scope, owner_id, org_id, workspace_id, agent_id, session_id, content, tags_json, importance, created_at, updated_at, metadata_json, record_json" +
          ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      );
      const ts = "2026-12-17T00:00:00.000Z";
      db.exec("BEGIN IMMEDIATE");
      try {
        for (let i = 0; i < 5000; i += 1) {
          const id = `mem-seed-${i}`;
          const sessionId = `other-sess-${i % 1000}`;
          const content = `Turn payload ${i}`;
          const record = {
            id,
            kind: "episodic",
            scope: "session",
            agentId: "agent-1",
            sessionId,
            content,
            tags: ["conversation"],
            importance: 0.5,
            createdAt: ts,
            updatedAt: ts,
          };
          insert.run(
            id,
            "episodic",
            "session",
            null,
            null,
            null,
            "agent-1",
            sessionId,
            content,
            JSON.stringify(["conversation"]),
            0.5,
            ts,
            ts,
            null,
            JSON.stringify(record),
          );
        }
        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }

      const plan = db
        .prepare(
          "EXPLAIN QUERY PLAN " +
            "SELECT *, rowid AS _rid FROM omega_memory WHERE scope = ? AND session_id = ? " +
            "UNION " +
            "SELECT *, rowid AS _rid FROM omega_memory WHERE scope = ? AND json_extract(metadata_json, '$.sessionId') = ?",
        )
        .all("session", "target-session", "session", "target-session")
        .map((row) => String(row["detail"] ?? ""));
      expect(plan.some((line) => line.includes("omega_memory_scope_session_idx"))).toBe(true);
      expect(plan.some((line) => line.includes("omega_memory_meta_session_idx"))).toBe(true);
    } finally {
      db.close();
    }

    const store = await SqliteMemoryStore.open(dbPath);
    try {
      await store.put({
        kind: "episodic",
        scope: "session",
        agentId: "agent-1",
        sessionId: "target-session",
        content: "Direct sessionId turn",
        tags: ["conversation"],
        importance: 0.6,
      });
      await store.put({
        kind: "semantic",
        scope: "agent",
        agentId: "agent-1",
        content: "Metadata sessionId note",
        tags: ["note"],
        importance: 0.6,
        metadata: { sessionId: "target-session" },
      });

      const allTarget = await store.listSessionRecords("target-session");
      const sessionOnly = await store.listSessionRecords("target-session", "session");

      expect(allTarget.map((r) => r.content)).toEqual([
        "Direct sessionId turn",
        "Metadata sessionId note",
      ]);
      expect(sessionOnly.map((r) => r.content)).toEqual(["Direct sessionId turn"]);
    } finally {
      store.close();
    }
  });
});
