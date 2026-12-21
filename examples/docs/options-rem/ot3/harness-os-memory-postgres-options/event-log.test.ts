// HarnessOsMemoryPostgresOptions, checked without a database: an array-backed client stands in for
// Postgres, and a stand-in `psql` records its arguments, its password variable and its input.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { MemoryPostgresQueryClient } from "@omega/core/harness-os-memory-event-log";
import { main } from "./event-log.ts";

/** Event rows kept in an array and the chain-head anchor row beside them; records the table each statement names. */
function arrayClient() {
  const rows: { seq: number; payload: string }[] = [];
  const anchors: string[] = [];
  const tables: string[] = [];
  let closed = 0;
  const client: MemoryPostgresQueryClient = {
    query(sql, params = []) {
      const table = /(?:TABLE IF NOT EXISTS|FROM|INTO)\s+("[^"]+"\."[^"]+")/.exec(sql)?.[1] ?? "?";
      tables.push(table);
      const anchorTable = table.endsWith('_anchor"');
      if (/^\s*INSERT/i.test(sql)) {
        if (anchorTable) anchors.splice(0, anchors.length, String(params[0]));
        else rows.push({ seq: Number(params[0]), payload: String(params[23]) });
      }
      if (/^\s*SELECT/i.test(sql)) {
        if (anchorTable) return anchors.map((payload_json) => ({ payload_json }));
        return rows.map((row) => ({ payload_json: row.payload }));
      }
      return [];
    },
    close: () => {
      closed += 1;
    }
  };
  return { client, rows, anchors, tables, closed: () => closed };
}

/** A stand-in psql: logs argv, PGPASSWORD and stdin, prints nothing (no rows). */
function fakePsql(dir: string) {
  const log = join(dir, "psql.log");
  const command = join(dir, "psql");
  writeFileSync(
    command,
    `#!/bin/sh\n{ echo "argv: $*"; echo "PGPASSWORD=\${PGPASSWORD:-unset}"; cat; echo; echo '---'; } >> "${log}"\n`
  );
  chmodSync(command, 0o755);
  return { command, calls: () => readFileSync(log, "utf8").split("---\n").filter((call) => call.trim() !== "") };
}

function tempRoot() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omega-harness-pg-")));
  mkdirSync(join(root, "sandboxes"));
  return root;
}

test("events go to <schema>.<table> through the client, replay on the next start, and no JSONL is written", async (t) => {
  const root = tempRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const db = arrayClient();
  const psql = fakePsql(root);
  const result = await main(root, db.client, psql.command);

  assert.deepEqual(result.replayed, ["Backups run at 02:00."]);
  assert.equal(result.jsonlWritten, false);
  assert.equal(db.rows.length, 1, "one append, one event row; the second start only reads");
  assert.equal(db.anchors.length, 1, "the append also writes the one chain-head anchor row");
  assert.equal(JSON.parse(db.anchors[0]!).seq, db.rows[0]!.seq, "the anchor names the appended event");
  assert.ok(
    db.tables.every((table) => table === '"desk"."memory_events"' || table === '"desk"."memory_events_anchor"'),
    db.tables.join(", ")
  );
  assert.ok(db.tables.includes('"desk"."memory_events_anchor"'), "the anchor table sits beside the event table");
  assert.equal(result.noRootDir, "memory.postgresEventLog requires rootDir.");
  assert.equal(result.alsoSqlite, "memory cannot configure both SQLite and Postgres event-log backends.");
});

test("without a client: one psql per statement, the password as PGPASSWORD, defaults public.omega_memory_events", async (t) => {
  const root = tempRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const psql = fakePsql(root);
  await main(root, arrayClient().client, psql.command);

  const calls = psql.calls();
  assert.ok(calls.length >= 2, "setup, then the load");
  for (const call of calls) {
    assert.match(call, /argv: .*--dbname postgres:\/\/omega@db\.internal:5432\/omega/);
    assert.doesNotMatch(call.split("\n")[0]!, /s3cret/, "the password is not on the command line");
    assert.match(call, /PGPASSWORD=s3cret/);
  }
  assert.match(calls[0]!, /CREATE TABLE IF NOT EXISTS "public"\."omega_memory_events"/);
  assert.match(calls[1]!, /SELECT payload_json::text AS payload_json FROM "public"\."omega_memory_events"/);
});

test("no client and no connection string, or a name that is not an identifier, fails the start", async (t) => {
  const root = tempRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { defineHarness } = await import("@omega/core");
  const start = (postgresEventLog: object) =>
    defineHarness({
      name: "desk",
      rootDir: join(root, "state"),
      sandboxOptions: { baseDir: join(root, "sandboxes") },
      memory: { postgresEventLog },
      sandbox: "local"
    }).start();
  const persistence = (error: { code?: string }) => error.code === "MEV_INVALID_PERSISTENCE";
  await assert.rejects(start({}), persistence);
  await assert.rejects(start({ client: arrayClient().client, table: "memory-events" }), persistence);
  await assert.rejects(start({ client: arrayClient().client, schema: "1desk" }), persistence);
});
