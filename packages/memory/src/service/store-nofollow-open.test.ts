import {
  constants, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync,
  symlinkSync, unlinkSync, writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createManagedMemoryStore, type NodeOpRecord } from "./store.js";
import { OMEGA_MEMORY_ADMIN_OP_PROTOCOL } from "./types.js";

// Ruling fi-security ADDENDUM-1 R2: the managed service log is opened with numeric flags that add O_NOFOLLOW, and the opened
// descriptor is fstat()ed (a non-regular file or nlink != 1 is refused). A link planted between the lstat check and the open
// must not be followed. Synthetic fixtures only; the real filesystem is used except for the two hooks below.
const hook = vi.hoisted(() => ({
  log: "",
  /** Runs once, right after the first lstat of the log path returned (or threw), before the caller can open the path. */
  afterLstat: undefined as (() => void) | undefined,
  opens: [] as Array<{ flags: unknown; mode: unknown }>
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const { storePathOf } = await import("../held-directory.test-support.js");
  return {
    ...actual,
    lstatSync: ((...args: Parameters<typeof actual.lstatSync>) => {
      let result: unknown;
      let failure: unknown;
      let failed = false;
      try { result = actual.lstatSync(...args); } catch (error) { failed = true; failure = error; }
      if (String(args[0]) === hook.log && hook.afterLstat !== undefined) {
        const plant = hook.afterLstat;
        hook.afterLstat = undefined;
        plant();
      }
      if (failed) throw failure;
      return result;
    }) as typeof actual.lstatSync,
    openSync: (...args: Parameters<typeof actual.openSync>) => {
      if (storePathOf(args[0]) === hook.log) hook.opens.push({ flags: args[1], mode: args[2] });
      return actual.openSync(...args);
    }
  };
});

const RECORD: NodeOpRecord = {
  protocol: OMEGA_MEMORY_ADMIN_OP_PROTOCOL, op: "node_added", path: "org:nofollow-open",
  kind: "org", version: 1, at: "2026-07-01T00:00:00.000Z", by: "nofollow-admin"
};
const SECOND: NodeOpRecord = { ...RECORD, path: "org:nofollow-open-second" };
const LINE = `${JSON.stringify(RECORD)}\n`;
const VICTIM_BYTES = "ERASURE_CANARY_1 outside victim bytes\n";
const roots: string[] = [];
let root: string;
let outside: string;
let log: string;
let victim: string;
let dangling: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omega-nofollow-open-store-"));
  outside = mkdtempSync(join(tmpdir(), "omega-nofollow-open-outside-"));
  roots.push(root, outside);
  mkdirSync(join(root, "memory-service"));
  log = join(root, "memory-service", "tree.jsonl");
  victim = join(outside, "victim.jsonl");
  dangling = join(outside, "created-by-link.jsonl");
  hook.log = log;
  hook.afterLstat = undefined;
  hook.opens.length = 0;
});

afterEach(() => { hook.afterLstat = undefined; hook.log = ""; });
afterAll(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function append(record: NodeOpRecord = RECORD): void {
  createManagedMemoryStore({ rootDir: root }).appendNodeOp(record);
}

function caught(operation: () => void): unknown {
  try { operation(); } catch (error) { return error; }
  return undefined;
}

function plantLink(target: string): () => void {
  return () => {
    if (existsSync(log) || lstatExists(log)) unlinkSync(log);
    symlinkSync(target, log);
  };
}

function lstatExists(file: string): boolean {
  try { lstatSync(file); return true; } catch { return false; }
}

describe("managed service log no-follow open", () => {
  it("CONTROL a regular log still appends the record and the file is mode 0600", () => {
    append();
    expect(readFileSync(log, "utf8")).toBe(LINE);
    expect(statSync(log).mode & 0o777, "a new log is created private").toBe(0o600);
    append(SECOND);
    expect(readFileSync(log, "utf8")).toBe(`${LINE}${JSON.stringify(SECOND)}\n`);
    expect(createManagedMemoryStore({ rootDir: root }).loadNodeOps()).toEqual([RECORD, SECOND]);
  });

  it("a log name that is a dangling symlink makes the append throw and creates no file through the link", () => {
    symlinkSync(dangling, log);
    expect(caught(() => append()) instanceof Error, "the append through a dangling link rejects").toBe(true);
    expect(existsSync(dangling), "no file is created at the link target").toBe(false);
    expect(readdirSync(outside), "nothing appears outside the store").toEqual([]);
    expect(lstatSync(log).isSymbolicLink(), "the link itself is left in place").toBe(true);
  });

  it("a log name that is a symlink to an existing outside file makes the append throw and leaves that file byte-identical", () => {
    writeFileSync(victim, VICTIM_BYTES);
    symlinkSync(victim, log);
    expect(caught(() => append()) instanceof Error, "the append through a link to an outside file rejects").toBe(true);
    expect(readFileSync(victim, "utf8") === VICTIM_BYTES, "the outside file is byte-identical").toBe(true);
    expect(readdirSync(outside)).toEqual(["victim.jsonl"]);
  });

  it("a dangling link planted between the lstat check and the open is not followed and creates no file", () => {
    hook.afterLstat = plantLink(dangling);
    const error = caught(() => append());
    expect(hook.afterLstat, "the link was planted between the check and the open").toBeUndefined();
    expect(lstatSync(log).isSymbolicLink(), "the planted link is at the log name").toBe(true);
    expect(error instanceof Error, "the open refuses the planted dangling link").toBe(true);
    expect(existsSync(dangling), "no file is created at the link target").toBe(false);
    expect(readdirSync(outside), "no new file appears outside the store").toEqual([]);
  });

  it("a link to an existing outside file planted between the lstat check and the open is not followed and leaves it byte-identical", () => {
    writeFileSync(victim, VICTIM_BYTES);
    hook.afterLstat = plantLink(victim);
    const error = caught(() => append());
    expect(hook.afterLstat, "the link was planted between the check and the open").toBeUndefined();
    expect(lstatSync(log).isSymbolicLink(), "the planted link is at the log name").toBe(true);
    expect(error instanceof Error, "the open refuses the planted link").toBe(true);
    expect(readFileSync(victim, "utf8") === VICTIM_BYTES, "the outside file is byte-identical").toBe(true);
    expect(readdirSync(outside), "no new file appears outside the store").toEqual(["victim.jsonl"]);
  });

  it("a dangling link replacing an existing regular log between the lstat check and the open is not followed and creates no file", () => {
    append();
    hook.afterLstat = plantLink(dangling);
    const error = caught(() => append(SECOND));
    expect(hook.afterLstat, "the link was planted between the check and the open").toBeUndefined();
    expect(error instanceof Error, "the open refuses the planted dangling link").toBe(true);
    expect(existsSync(dangling), "no file is created at the link target").toBe(false);
    expect(readdirSync(outside), "no new file appears outside the store").toEqual([]);
  });

  it("a link to an outside file replacing an existing regular log between the lstat check and the open leaves the outside file byte-identical", () => {
    append();
    writeFileSync(victim, VICTIM_BYTES);
    hook.afterLstat = plantLink(victim);
    const error = caught(() => append(SECOND));
    expect(hook.afterLstat, "the link was planted between the check and the open").toBeUndefined();
    expect(error instanceof Error, "the open refuses the planted link").toBe(true);
    expect(readFileSync(victim, "utf8") === VICTIM_BYTES, "the outside file is byte-identical").toBe(true);
    expect(readdirSync(outside), "no new file appears outside the store").toEqual(["victim.jsonl"]);
  });

  it("a hard-linked log (nlink 2) makes the append throw and the other name keeps its bytes", () => {
    append();
    const other = join(root, "memory-service", "tree-other-name.jsonl");
    linkSync(log, other);
    expect(statSync(log).nlink).toBe(2);
    const before = readFileSync(other);
    expect(caught(() => append(SECOND)) instanceof Error, "a multiply linked log is refused").toBe(true);
    expect(readFileSync(other).equals(before), "the other name keeps its bytes").toBe(true);
    expect(readFileSync(log).equals(before), "the log name keeps its bytes").toBe(true);
  });

  it("a hard link to an outside file at the log name makes the append throw and leaves that file byte-identical", () => {
    writeFileSync(victim, VICTIM_BYTES);
    linkSync(victim, log);
    expect(caught(() => append()) instanceof Error, "a log that is an alias of an outside file is refused").toBe(true);
    expect(readFileSync(victim, "utf8") === VICTIM_BYTES, "the outside file is byte-identical").toBe(true);
  });

  it("the log is opened with numeric flags that include O_NOFOLLOW, O_APPEND and O_CREAT and mode 0600", () => {
    append();
    expect(hook.opens.length).toBeGreaterThan(0);
    const { flags, mode } = hook.opens[0] as { flags: unknown; mode: unknown };
    expect(typeof flags, "the flags are a number, not a string such as a+").toBe("number");
    expect(((flags as number) & constants.O_NOFOLLOW) === constants.O_NOFOLLOW, "O_NOFOLLOW is set").toBe(true);
    expect(((flags as number) & constants.O_APPEND) === constants.O_APPEND, "O_APPEND is set").toBe(true);
    expect(((flags as number) & constants.O_CREAT) === constants.O_CREAT, "O_CREAT is set").toBe(true);
    expect(flags, "the readable open is exactly O_RDWR|O_APPEND|O_CREAT|O_NOFOLLOW")
      .toBe(constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW);
    expect(mode, "the creation mode is 0600").toBe(0o600);
  });

  it("every open of the log across repeated appends carries O_NOFOLLOW", () => {
    append();
    append(SECOND);
    expect(hook.opens).toHaveLength(2);
    expect(hook.opens.every(({ flags }) => typeof flags === "number" && (flags & constants.O_NOFOLLOW) === constants.O_NOFOLLOW),
      "no open of the log lacks O_NOFOLLOW").toBe(true);
  });
});

