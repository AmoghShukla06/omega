import { appendFileSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createMemoryEventLog, createMemoryScopeRef, createMemorySqliteEventStore } from "@omega/core";
import { memoryCommand, type MemoryCommandIo } from "./memory-command.js";
import { MEMORY_COMMANDS } from "./family-inventories/memory.js";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as { DatabaseSync: new (p: string) => { exec(s: string): void; prepare(s: string): { all(): unknown[] }; close(): void } };
const scope = createMemoryScopeRef({ id: "user:ada", scope: "user", userId: "ada" });
const producer = { id: "desk", source: "user" } as const;

function logWith(texts: readonly string[]): string {
  const filePath = path.join(mkdtempSync(path.join(tmpdir(), "omega-evlog-cli-")), "events.jsonl");
  const log = createMemoryEventLog({ filePath, fsync: false, vectorCache: false });
  for (const text of texts) log.append({ kind: "observe", scope, producer, content: { text } });
  log.close?.();
  return filePath;
}

async function run(args: string[]): Promise<{ code: number; out: string; err: string }> {
  let out = "";
  let err = "";
  const io: MemoryCommandIo = {
    stdout: { write: (chunk: string) => { out += chunk; return true; } },
    stderr: { write: (chunk: string) => { err += chunk; return true; } },
    stdin: (async function* () {})()
  };
  const code = await memoryCommand(args, io);
  return { code, out, err };
}

describe("omega memory event-log verify", () => {
  it("exits 0 for an intact log", async () => {
    const filePath = logWith(["one", "two"]);
    const { code, out } = await run(["event-log", "verify", filePath]);
    expect(code).toBe(0);
    expect(out).toContain("hash chain: intact over 2 event(s)");
  });

  it("exits 1 for a torn tail and leaves the file as it was", async () => {
    const filePath = logWith(["one"]);
    appendFileSync(filePath, '{"protocol":"omega-memory-event');
    const before = readFileSync(filePath);
    const { code, out } = await run(["event-log", "verify", filePath, "--json"]);
    expect(code).toBe(1);
    const report = JSON.parse(out) as { ok: boolean; quarantined: { code: string }[] };
    expect(report.ok).toBe(false);
    expect(report.quarantined.map((line) => line.code)).toEqual(["torn_trailing"]);
    expect(readFileSync(filePath).equals(before)).toBe(true);
  });

  it("exits 1 when an event's content was edited", async () => {
    const filePath = logWith(["one", "two"]);
    writeFileSync(filePath, readFileSync(filePath, "utf8").replace('"text":"one"', '"text":"uno"'));
    const { code, out } = await run(["event-log", "verify", filePath]);
    expect(code).toBe(1);
    expect(out).toContain("hash chain: broken at seq");
  });

  it("refuses a missing file and a missing argument, and is listed in the memory inventory", async () => {
    await expect(run(["event-log", "verify"])).rejects.toThrow(/Usage: omega memory event-log verify/);
    await expect(run(["event-log", "verify", "/nonexistent/events.jsonl"])).rejects.toThrow(/No memory event log/);
    expect(MEMORY_COMMANDS.lines.map((line) => line.usage)).toContain("omega memory event-log verify <events.jsonl> [--json]");
  });
});

describe("omega memory event-log repair", () => {
  const damaged = (): { filePath: string; bytes: Buffer } => {
    const filePath = logWith(["one", "two", "three"]);
    writeFileSync(filePath, readFileSync(filePath, "utf8").replace('"text":"two"', '"text":"deux"'));
    return { filePath, bytes: readFileSync(filePath) };
  };

  it("--dry-run reports the plan, exits 1 and changes nothing", async () => {
    const { filePath, bytes } = damaged();
    const { code, out } = await run(["event-log", "repair", "--store", filePath, "--dry-run", "--json"]);
    expect(code).toBe(1);
    expect(JSON.parse(out)).toMatchObject({ ok: false, status: "would_repair", keptThroughSeq: 0, dropped: { events: 2, fromSeq: 1, toSeq: 2 } });
    expect(readFileSync(filePath).equals(bytes)).toBe(true);
  });

  it("cuts a failed file log back, keeps a byte-identical backup and leaves a log that verifies", async () => {
    const { filePath, bytes } = damaged();
    expect((await run(["event-log", "verify", filePath])).code).toBe(1);
    const { code, out } = await run(["event-log", "repair", "--store", filePath]);
    expect(code).toBe(0);
    expect(out).toContain("repaired:");
    expect(out).toContain("backup:");
    const backup = readdirSync(path.dirname(filePath)).find((name) => name.includes(".pre-repair-") && !name.includes(".anchor."));
    expect(backup).toBeDefined();
    expect(readFileSync(path.join(path.dirname(filePath), backup as string)).equals(bytes)).toBe(true);
    expect((await run(["event-log", "verify", filePath])).code).toBe(0);
  });

  it("repairs a SQLite store and leaves the dropped rows in the quarantine table", async () => {
    const databasePath = path.join(mkdtempSync(path.join(tmpdir(), "omega-evlog-cli-sqlite-")), "events.sqlite");
    const store = createMemorySqliteEventStore({ databasePath });
    const log = createMemoryEventLog({ eventStore: store });
    for (const text of ["one", "two", "three"]) log.append({ kind: "observe", scope, producer, content: { text } });
    store.close?.();
    const db = new DatabaseSync(databasePath);
    db.exec("UPDATE omega_memory_events SET payload_json = replace(payload_json, 'two', 'deux') WHERE event_seq = 1");
    db.close();
    const { code, out } = await run(["event-log", "repair", "--store", databasePath]);
    expect(code).toBe(0);
    expect(out).toContain("quarantine table: omega_memory_events_quarantine");
    const check = new DatabaseSync(databasePath);
    expect(check.prepare("SELECT event_seq FROM omega_memory_events_quarantine ORDER BY event_seq").all()).toEqual([{ event_seq: 1 }, { event_seq: 2 }]);
    check.close();
  });

  it("a healthy log exits 0 without a backup, and bad usage is refused", async () => {
    const filePath = logWith(["one"]);
    const { code, out } = await run(["event-log", "repair", "--store", filePath]);
    expect(code).toBe(0);
    expect(out).toContain("ok:");
    expect(readdirSync(path.dirname(filePath)).some((name) => name.includes(".pre-repair-"))).toBe(false);
    await expect(run(["event-log", "repair"])).rejects.toThrow(/Usage: omega memory event-log repair/);
    await expect(run(["event-log", "repair", "--store", "/nonexistent/events.jsonl"])).rejects.toThrow(/No memory event log/);
    const badFlag = await run(["event-log", "repair", "--store", filePath, "--force"]);
    expect(badFlag.code).toBe(2);
    expect(badFlag.err).toContain("omega memory event-log: unknown flag --force.");
    expect(MEMORY_COMMANDS.lines.map((line) => line.usage)).toContain("omega memory event-log repair --store <events.jsonl|events.sqlite> [--dry-run] [--json]");
  });
});
