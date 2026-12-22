/**
 * An erase re-hashes the log and replaces the head anchor. The two must land together: an anchor that cannot be
 * written fails the erase before the log changes, a failure after the log was replaced leaves a log that still
 * verifies, and the rename that replaces the log is followed by a flush of its directory.
 */
import * as realFs from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hooks = vi.hoisted(() => ({
  renameFailures: new Map<string, number>(), // target path -> which rename of it fails (1-based); a negative n fails the nth and every later one
  renameCounts: new Map<string, number>(),
  trace: [] as string[],
  fdPaths: new Map<number, string>()
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const { storePathOf } = await import("../held-directory.test-support.js");
  return {
    ...actual,
    openSync: ((file: string, ...rest: unknown[]) => {
      const fd = (actual.openSync as (...a: unknown[]) => number)(file, ...rest);
      hooks.fdPaths.set(fd, storePathOf(file));
      return fd;
    }) as typeof actual.openSync,
    fsyncSync: ((fd: number) => {
      hooks.trace.push(`fsync:${hooks.fdPaths.get(fd) ?? fd}`);
      return actual.fsyncSync(fd);
    }) as typeof actual.fsyncSync,
    renameSync: ((from: string, to: string) => {
      const target = storePathOf(to);
      const count = (hooks.renameCounts.get(target) ?? 0) + 1;
      hooks.renameCounts.set(target, count);
      const failAt = hooks.renameFailures.get(target);
      if (failAt !== undefined && (failAt === count || (failAt < 0 && count >= -failAt))) throw Object.assign(new Error("injected rename failure"), { code: "EIO" });
      hooks.trace.push(`rename:${target}`);
      return actual.renameSync(from, to);
    }) as typeof actual.renameSync
  };
});

const { createMemoryScopeRef } = await import("../contracts.js");
const { createMemoryEventLog } = await import("./index.js");

const dirs: string[] = [];
beforeEach(() => {
  hooks.renameFailures.clear();
  hooks.renameCounts.clear();
  hooks.trace.length = 0;
  hooks.fdPaths.clear();
});
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});
async function tmp(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-evlog-erase-atomic-"));
  dirs.push(dir);
  return dir;
}
const scope = createMemoryScopeRef({ id: "scope-a", scope: "agent", orgId: "acme", agentId: "a" });
const producer = { id: "w", source: "learning" as const };
const eraser = { id: "dpo", source: "user" as const };

function seed(file: string, options: { anchor?: false } = {}) {
  const log = createMemoryEventLog({ filePath: file, ...options });
  const events = Array.from({ length: 5 }, (_, index) => log.append({ kind: "claim", scope, producer, content: { text: `text-${index}` } }));
  return { log, events };
}

describe("MemoryEventLog.erase commits the log and its anchor together", () => {
  it("fails the erase, with the log file untouched, when the anchor cannot be written", async () => {
    const file = path.join(await tmp(), "log.jsonl");
    const { log, events } = seed(file);
    const before = realFs.readFileSync(file, "utf8");
    const anchorBefore = realFs.readFileSync(`${file}.anchor.json`);
    realFs.rmSync(`${file}.anchor.json`);
    realFs.mkdirSync(`${file}.anchor.json`); // the anchor cannot be written: its name is a directory (the temp name is random, so it cannot be blocked)
    expect(() => log.erase!(events[2]!.id, { reason: "gdpr", producer: eraser })).toThrow();
    expect(realFs.readFileSync(file, "utf8")).toBe(before);
    realFs.rmdirSync(`${file}.anchor.json`);
    realFs.writeFileSync(`${file}.anchor.json`, anchorBefore);
    expect(createMemoryEventLog({ filePath: file }).loadReport()?.verified).toBe(true);
    expect(log.getEvent(events[2]!.id)?.erased).not.toBe(true); // the in-memory log did not change either
  });

  it("leaves a log that verifies when every anchor write after the appends fails (the erase either fails whole or lands whole)", async () => {
    const file = path.join(await tmp(), "log.jsonl");
    const { log, events } = seed(file);
    hooks.renameFailures.set(`${file}.anchor.json`, -6); // the five appends write the anchor; every later write fails
    let erased = true;
    try {
      log.erase!(events[2]!.id, { reason: "gdpr", producer: eraser });
    } catch {
      erased = false;
    }
    hooks.renameFailures.clear();
    const reopened = createMemoryEventLog({ filePath: file });
    expect(reopened.loadReport()).toMatchObject({ verified: true });
    expect(reopened.getEvent(events[2]!.id)?.erased === true).toBe(erased);
    reopened.append({ kind: "claim", scope, producer, content: { text: "after" } }); // appends keep working
  });

  it("leaves a log that verifies when only the write after the log was replaced fails", async () => {
    const file = path.join(await tmp(), "log.jsonl");
    const { log, events } = seed(file);
    hooks.renameFailures.set(`${file}.anchor.json`, 7); // five appends, the write before the log is replaced, then the one after it
    try {
      log.erase!(events[2]!.id, { reason: "gdpr", producer: eraser });
    } catch {
      // either outcome is fine; what matters is the log on disk
    }
    hooks.renameFailures.clear();
    const reopened = createMemoryEventLog({ filePath: file });
    expect(reopened.loadReport()).toMatchObject({ verified: true });
    reopened.append({ kind: "claim", scope, producer, content: { text: "after" } });
  });

  it("leaves a log that verifies when the process stops after the anchor was written and before the log was replaced", async () => {
    const file = path.join(await tmp(), "log.jsonl");
    const { log, events } = seed(file);
    const before = realFs.readFileSync(file, "utf8");
    hooks.renameFailures.set(file, 1);
    expect(() => log.erase!(events[2]!.id, { reason: "gdpr", producer: eraser })).toThrow(/could not be replaced \(EIO\)/);
    expect(realFs.readFileSync(file, "utf8")).toBe(before);
    const reopened = createMemoryEventLog({ filePath: file });
    expect(reopened.loadReport()).toMatchObject({ verified: true });
    expect(reopened.getEvent(events[2]!.id)?.erased).not.toBe(true);
    reopened.append({ kind: "claim", scope, producer, content: { text: "after" } });
    expect(createMemoryEventLog({ filePath: file }).loadReport()?.verified).toBe(true);
  });

  it("flushes the log's directory after the rename, with the anchor off", async () => {
    const dir = await tmp();
    const file = path.join(dir, "log.jsonl");
    const { log, events } = seed(file, { anchor: false });
    hooks.trace.length = 0;
    log.erase!(events[2]!.id, { reason: "gdpr", producer: eraser });
    const renamed = hooks.trace.indexOf(`rename:${file}`);
    expect(renamed).toBeGreaterThanOrEqual(0);
    expect(hooks.trace.slice(renamed + 1)).toContain(`fsync:${dir}`);
  });

  it("flushes the log's directory after the rename, with the anchor on", async () => {
    const dir = await tmp();
    const file = path.join(dir, "log.jsonl");
    const { log, events } = seed(file);
    hooks.trace.length = 0;
    log.erase!(events[2]!.id, { reason: "gdpr", producer: eraser });
    const renamed = hooks.trace.indexOf(`rename:${file}`);
    expect(hooks.trace.slice(renamed + 1)).toContain(`fsync:${dir}`);
    expect(createMemoryEventLog({ filePath: file }).loadReport()?.verified).toBe(true);
  });
});
