import { constants, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createManagedMemoryStore, type NodeOpRecord } from "./store.js";
import { OMEGA_MEMORY_ADMIN_OP_PROTOCOL } from "./types.js";

// Dispatch fault injection, NOT a POSIX permission proof. The separate permissions suite supplies that proof.
const io = vi.hoisted(() => ({
  target: "",
  opened: new Set<number>(),
  events: [] as string[],
  fd: undefined as number | undefined,
  statFds: [] as number[],
  writeFds: [] as number[],
  readFds: [] as number[],
  openError: undefined as Error | undefined,
  appendError: undefined as Error | undefined,
  fault: "",
  failure: Object.assign(new Error("injected append operation failure"), { code: "EIO" }),
  nonRegular: false,
  nlink: undefined as number | undefined,
  replaceAfterOpen: false,
  maxWrite: Infinity,
  opens: [] as Array<{ flags: unknown; mode: unknown }>
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const { storePathOf } = await import("../held-directory.test-support.js");
  function step(name: string): void {
    io.events.push(name);
    if (io.fault === name) throw io.failure;
  }
  return {
    ...actual,
    openSync: (...args: Parameters<typeof actual.openSync>) => {
      if (storePathOf(args[0]) !== io.target) return actual.openSync(...args);
      const flags = args[1];
      // The numeric flags are the ruling (fi-security ADDENDUM-1 R2): a string flag is neither readable nor append-only here.
      const readable = flags === (actual.constants.O_RDWR | actual.constants.O_APPEND | actual.constants.O_CREAT | actual.constants.O_NOFOLLOW);
      const appendOnly = flags === (actual.constants.O_WRONLY | actual.constants.O_APPEND | actual.constants.O_CREAT | actual.constants.O_NOFOLLOW);
      io.opens.push({ flags, mode: args[2] });
      step(`open-${readable ? "readable" : appendOnly ? "append" : String(flags)}`);
      if (readable && io.openError !== undefined) throw io.openError;
      if (appendOnly && io.appendError !== undefined) throw io.appendError;
      const fd = actual.openSync(...args);
      io.opened.add(fd);
      io.fd = fd;
      if (io.replaceAfterOpen) {
        io.replaceAfterOpen = false;
        actual.renameSync(io.target, `${io.target}.opened`);
        actual.writeFileSync(io.target, "replacement\n");
      }
      return fd;
    },
    fstatSync: (fd: number) => {
      if (io.opened.has(fd)) {
        step("stat");
        io.statFds.push(fd);
      }
      const stat = actual.fstatSync(fd);
      if (io.opened.has(fd) && io.nonRegular) stat.isFile = () => false;
      if (io.opened.has(fd) && io.nlink !== undefined) stat.nlink = io.nlink;
      return stat;
    },
    readSync: (fd: number, buffer: Buffer, offset: number, length: number, position: number | null) => {
      if (io.opened.has(fd)) {
        step("read");
        io.readFds.push(fd);
      }
      return actual.readSync(fd, buffer, offset, length, position);
    },
    writeSync: (fd: number, buffer: Buffer, offset: number, length: number, position?: number | null) => {
      if (io.opened.has(fd)) {
        step("write");
        io.writeFds.push(fd);
        return actual.writeSync(fd, buffer, offset, Math.min(length, io.maxWrite), position);
      }
      return actual.writeSync(fd, buffer, offset, length, position);
    },
    fsyncSync: (fd: number) => {
      if (io.opened.has(fd)) step("sync");
      return actual.fsyncSync(fd);
    },
    closeSync: (fd: number) => {
      const owned = io.opened.has(fd);
      actual.closeSync(fd);
      io.opened.delete(fd);
      if (owned) step("close");
    }
  };
});

const READABLE_FLAGS = constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW;
const APPEND_ONLY_FLAGS = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW;

const RECORD: NodeOpRecord = {
  protocol: OMEGA_MEMORY_ADMIN_OP_PROTOCOL, op: "node_added", path: "org:permission-io",
  kind: "org", version: 1, at: "2026-07-01T00:00:00.000Z", by: "permission-io-admin"
};
const LINE = `${JSON.stringify(RECORD)}\n`;
let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omega-permission-io-"));
  mkdirSync(join(root, "memory-service"));
  io.target = join(root, "memory-service", "tree.jsonl");
  io.opened.clear();
  io.events.length = 0;
  io.statFds.length = 0;
  io.writeFds.length = 0;
  io.readFds.length = 0;
  io.fd = undefined;
  io.openError = Object.assign(new Error("injected read access denial"), { code: "EACCES" });
  io.appendError = undefined;
  io.fault = "";
  io.failure = Object.assign(new Error("injected append operation failure"), { code: "EIO" });
  io.nonRegular = false;
  io.nlink = undefined;
  io.opens.length = 0;
  io.replaceAfterOpen = false;
  io.maxWrite = Infinity;
});

afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function append(): void {
  createManagedMemoryStore({ rootDir: root }).appendNodeOp(RECORD);
}

function caught(operation: () => void): unknown {
  try { operation(); } catch (error) { return error; }
  return undefined;
}

describe("standalone store access fallback I/O", () => {
  it.each(["EACCES", "EPERM"])("FALLBACK-ACCESS retries only access-denied open %s and syncs all short writes", (code) => {
    writeFileSync(io.target, "{}\n");
    io.openError = Object.assign(new Error("injected read access denial"), { code });
    io.maxWrite = 7;
    append();
    expect(io.events.slice(0, 3)).toEqual(["open-readable", "open-append", "stat"]);
    expect(io.opens, "both opens pass the numeric no-follow flags and the private creation mode").toEqual([
      { flags: READABLE_FLAGS, mode: 0o600 }, { flags: APPEND_ONLY_FLAGS, mode: 0o600 }
    ]);
    expect(io.statFds).toEqual([io.fd]);
    expect(io.readFds).toHaveLength(0);
    expect(io.writeFds.length).toBeGreaterThan(1);
    expect(io.writeFds.every((fd) => fd === io.fd), "all short writes use the append-only descriptor").toBe(true);
    expect(io.events.indexOf("sync")).toBeGreaterThan(io.events.lastIndexOf("write"));
    expect(io.events.slice(-2)).toEqual(["sync", "close"]);
    expect(io.opened.size).toBe(0);
    expect(readFileSync(io.target).equals(Buffer.from(`{}\n\n${LINE}`)), "unknown nonempty tail gets a conservative fence").toBe(true);
    expect(createManagedMemoryStore({ rootDir: root }).loadNodeOps()).toEqual([RECORD]);
  });

  it.each(["EIO", "EMFILE", "ENOENT"])("FALLBACK-OPEN propagates non-access open failure %s without retry", (code) => {
    writeFileSync(io.target, "{");
    const failure = Object.assign(new Error("injected non-access open failure"), { code });
    io.openError = failure;
    expect(caught(append) === failure, "unrelated open failure is not hidden").toBe(true);
    expect(io.events).toEqual(["open-readable"]);
    expect(io.opened.size).toBe(0);
    expect(readFileSync(io.target, "utf8") === "{", "failed open preserves bytes").toBe(true);
  });

  it("FALLBACK-DENIED propagates the actual append-open error without acknowledging", () => {
    writeFileSync(io.target, "{");
    const failure = Object.assign(new Error("injected append access denial"), { code: "EACCES" });
    io.appendError = failure;
    expect(caught(append) === failure, "failed append-only open is propagated unchanged").toBe(true);
    expect(io.events).toEqual(["open-readable", "open-append"]);
    expect(io.opened.size).toBe(0);
    expect(readFileSync(io.target, "utf8") === "{", "no descriptor means no writes").toBe(true);
  });

  it.each(["stat", "write", "sync", "close"])("FALLBACK-ERROR propagates append-only %s failure and closes", (fault) => {
    writeFileSync(io.target, "{");
    io.fault = fault;
    expect(caught(append) === io.failure, "append-only I/O error propagates unchanged").toBe(true);
    expect(io.events.filter((event) => event.startsWith("open-"))).toEqual(["open-readable", "open-append"]);
    expect(io.events.at(-1)).toBe("close");
    expect(io.opened.size).toBe(0);
    if (fault === "stat" || fault === "write") {
      expect(readFileSync(io.target, "utf8") === "{", "pre-write failure preserves the entire log").toBe(true);
      expect(io.events).not.toContain("sync");
    } else {
      expect(readFileSync(io.target).equals(Buffer.from(`{\n${LINE}`)), "later errors do not claim rollback").toBe(true);
    }
  });

  it.each(["stat", "read"])("FALLBACK-NO-MASK does not retry after readable-descriptor %s access failure", (fault) => {
    writeFileSync(io.target, "{");
    io.openError = undefined;
    io.failure = Object.assign(new Error("injected inspection access denial"), { code: "EACCES" });
    io.fault = fault;
    expect(caught(append) === io.failure, "inspection failures are never converted into append fallback").toBe(true);
    expect(io.events.filter((event) => event.startsWith("open-"))).toEqual(["open-readable"]);
    expect(io.events).not.toContain("write");
    expect(io.events).not.toContain("sync");
    expect(io.events.at(-1)).toBe("close");
    expect(io.opened.size).toBe(0);
    expect(readFileSync(io.target, "utf8") === "{", "failed inspection preserves bytes").toBe(true);
  });

  it("FALLBACK-REGULAR refuses an uninspectable non-regular opened object", () => {
    writeFileSync(io.target, "{");
    io.nonRegular = true;
    expect(caught(append) instanceof Error, "fallback requires a regular file").toBe(true);
    expect(io.events).toEqual(["open-readable", "open-append", "stat", "close"]);
    expect(io.opened.size).toBe(0);
    expect(readFileSync(io.target, "utf8") === "{", "refused object is not written").toBe(true);
  });

  it("FALLBACK-EMPTY appends without a leading fence when the opened regular file is empty", () => {
    writeFileSync(io.target, "");
    append();
    expect(io.events).toEqual(["open-readable", "open-append", "stat", "write", "sync", "close"]);
    expect(readFileSync(io.target).equals(Buffer.from(LINE)), "empty file needs no boundary").toBe(true);
  });

  it("FALLBACK-IDENTITY uses the opened file size and appends only to that descriptor", () => {
    writeFileSync(io.target, "{");
    io.replaceAfterOpen = true;
    append();
    expect(io.statFds).toEqual([io.fd]);
    expect(io.readFds).toHaveLength(0);
    expect(readFileSync(`${io.target}.opened`).equals(Buffer.from(`{\n${LINE}`)), "opened inode receives the conservative fence").toBe(true);
    expect(readFileSync(io.target, "utf8") === "replacement\n", "replacement pathname is untouched").toBe(true);
  });

  it("FALLBACK-FLAGS-NUMERIC opens the log with numeric flags that include O_NOFOLLOW, O_APPEND and O_CREAT", () => {
    writeFileSync(io.target, "{}\n");
    io.openError = undefined;
    append();
    expect(io.opens).toHaveLength(1);
    const flags = io.opens[0]?.flags;
    expect(typeof flags, "the readable open flags are a number, not a string such as a+").toBe("number");
    expect(((flags as number) & constants.O_NOFOLLOW) === constants.O_NOFOLLOW, "O_NOFOLLOW is set").toBe(true);
    expect(((flags as number) & constants.O_APPEND) === constants.O_APPEND, "O_APPEND is set").toBe(true);
    expect(((flags as number) & constants.O_CREAT) === constants.O_CREAT, "O_CREAT is set").toBe(true);
    expect(flags, "the readable open is exactly O_RDWR|O_APPEND|O_CREAT|O_NOFOLLOW").toBe(READABLE_FLAGS);
    expect(io.opens[0]?.mode, "the creation mode is 0600").toBe(0o600);
  });

  it("FALLBACK-FLAGS-NUMERIC-APPEND-ONLY opens the append-only fallback with numeric O_WRONLY|O_APPEND|O_CREAT|O_NOFOLLOW", () => {
    writeFileSync(io.target, "{}\n");
    append();
    expect(io.opens).toHaveLength(2);
    const flags = io.opens[1]?.flags;
    expect(typeof flags, "the append-only open flags are a number, not the string a").toBe("number");
    expect(((flags as number) & constants.O_NOFOLLOW) === constants.O_NOFOLLOW, "O_NOFOLLOW is set").toBe(true);
    expect(((flags as number) & constants.O_APPEND) === constants.O_APPEND, "O_APPEND is set").toBe(true);
    expect(((flags as number) & constants.O_CREAT) === constants.O_CREAT, "O_CREAT is set").toBe(true);
    expect(flags, "the append-only open is exactly O_WRONLY|O_APPEND|O_CREAT|O_NOFOLLOW").toBe(APPEND_ONLY_FLAGS);
    expect(io.opens[1]?.mode, "the creation mode is 0600").toBe(0o600);
  });

  it("FALLBACK-FSTAT-READABLE-REGULAR refuses a non-regular readable descriptor, closes it and writes nothing", () => {
    writeFileSync(io.target, "{");
    io.openError = undefined;
    io.nonRegular = true;
    expect(caught(append) instanceof Error, "a non-regular readable descriptor is refused").toBe(true);
    expect(io.events).toEqual(["open-readable", "stat", "close"]);
    expect(io.writeFds).toHaveLength(0);
    expect(io.opened.size).toBe(0);
    expect(readFileSync(io.target, "utf8") === "{", "refused object is not written").toBe(true);
  });

  it("FALLBACK-FSTAT-READABLE-NLINK refuses a readable descriptor whose fstat reports nlink 2, closes it and writes nothing", () => {
    writeFileSync(io.target, "{\n");
    io.openError = undefined;
    io.nlink = 2;
    expect(caught(append) instanceof Error, "a multiply linked log is refused").toBe(true);
    expect(io.events, "the descriptor is statted, closed and never written").toEqual(["open-readable", "stat", "close"]);
    expect(io.opened.size).toBe(0);
    expect(readFileSync(io.target, "utf8") === "{\n", "no byte is written to the multiply linked log").toBe(true);
  });

  it("FALLBACK-FSTAT-APPEND-NLINK refuses an append-only descriptor whose fstat reports nlink 2, closes it and writes nothing", () => {
    writeFileSync(io.target, "{\n");
    io.nlink = 2;
    expect(caught(append) instanceof Error, "a multiply linked log is refused on the fallback path too").toBe(true);
    expect(io.events).toEqual(["open-readable", "open-append", "stat", "close"]);
    expect(io.opened.size).toBe(0);
    expect(readFileSync(io.target, "utf8") === "{\n", "no byte is written to the multiply linked log").toBe(true);
  });
});
