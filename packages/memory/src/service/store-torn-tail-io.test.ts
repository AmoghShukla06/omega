import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createManagedMemoryStore, type NodeOpRecord } from "./store.js";
import { OMEGA_MEMORY_ADMIN_OP_PROTOCOL } from "./types.js";

const io = vi.hoisted(() => ({
  target: "",
  directory: "",
  opened: new Map<number, "file" | "directory">(),
  events: [] as string[],
  appendFd: undefined as number | undefined,
  statFds: [] as number[],
  reads: [] as { fd: number; length: number; position: number | null }[],
  fault: "",
  failure: Object.assign(new Error("injected store operation failure"), { code: "EIO" }),
  zeroRead: false,
  replaceAfterOpen: false,
  maxWrite: Infinity,
  writes: 0,
  throwAfterWrites: Infinity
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
      const name = storePathOf(args[0]);
      const pinOpen = typeof args[1] === "number" && (args[1] & actual.constants.O_DIRECTORY) !== 0 && (args[1] & actual.constants.O_NOFOLLOW) !== 0; // r6 P1-2: the directory pin's held descriptor, not the directory sync
      const role = name === io.target ? "file" : name === io.directory && !pinOpen ? "directory" : undefined;
      if (role !== undefined) step(`${role}-open`);
      const fd = actual.openSync(...args);
      if (role !== undefined) io.opened.set(fd, role);
      if (role === "file") {
        io.appendFd = fd;
        if (io.replaceAfterOpen) {
          io.replaceAfterOpen = false;
          actual.renameSync(io.target, `${io.target}.opened`);
          actual.writeFileSync(io.target, "replacement\n");
        }
      }
      return fd;
    },
    fstatSync: (fd: number) => {
      if (io.opened.get(fd) === "file") {
        step("file-stat");
        io.statFds.push(fd);
      }
      return actual.fstatSync(fd);
    },
    readSync: (fd: number, buffer: Buffer, offset: number, length: number, position: number | null) => {
      if (io.opened.get(fd) === "file") {
        step("file-read");
        io.reads.push({ fd, length, position });
        if (io.zeroRead) return 0;
      }
      return actual.readSync(fd, buffer, offset, length, position);
    },
    writeSync: (fd: number, buffer: Buffer, offset: number, length: number, position?: number | null) => {
      if (io.opened.get(fd) === "file") {
        step("file-write");
        if (io.writes >= io.throwAfterWrites) throw io.failure;
        io.writes += 1;
        return actual.writeSync(fd, buffer, offset, Math.min(length, io.maxWrite), position);
      }
      return actual.writeSync(fd, buffer, offset, length, position);
    },
    fsyncSync: (fd: number) => {
      const role = io.opened.get(fd);
      if (role !== undefined) step(`${role}-sync`);
      return actual.fsyncSync(fd);
    },
    closeSync: (fd: number) => {
      const role = io.opened.get(fd);
      actual.closeSync(fd);
      io.opened.delete(fd);
      if (role !== undefined) step(`${role}-close`);
    }
  };
});

const RECORD: NodeOpRecord = {
  protocol: OMEGA_MEMORY_ADMIN_OP_PROTOCOL,
  op: "node_added",
  path: "org:io-fixture",
  kind: "org",
  version: 1,
  at: "2026-07-01T00:00:00.000Z",
  by: "io-admin"
};
const LINE = `${JSON.stringify(RECORD)}\n`;
let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omega-service-tail-io-"));
  io.directory = join(root, "memory-service");
  io.target = join(io.directory, "tree.jsonl");
  io.opened.clear();
  io.events.length = 0;
  io.statFds.length = 0;
  io.reads.length = 0;
  io.appendFd = undefined;
  io.fault = "";
  io.zeroRead = false;
  io.replaceAfterOpen = false;
  io.maxWrite = Infinity;
  io.writes = 0;
  io.throwAfterWrites = Infinity;
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function seed(bytes: string): void {
  mkdirSync(io.directory, { recursive: true });
  writeFileSync(io.target, bytes, { mode: 0o600 });
}

function append(): void {
  createManagedMemoryStore({ rootDir: root }).appendNodeOp(RECORD);
}

function caught(operation: () => void): unknown {
  try { operation(); } catch (error) { return error; }
  return undefined;
}

describe("managed memory tail append I/O", () => {
  it("inspects only the final byte of the opened file and handles short writes before fsync", () => {
    const prior = " ".repeat(32 * 1024) + '{"unfinished":';
    seed(prior);
    io.maxWrite = 7;
    append();

    expect(io.statFds).toEqual([io.appendFd]);
    expect(io.reads).toEqual([{ fd: io.appendFd, length: 1, position: Buffer.byteLength(prior) - 1 }]);
    expect(io.writes).toBeGreaterThan(1);
    expect(readFileSync(io.target).equals(Buffer.from(`${prior}\n${LINE}`)), "short writes preserve the separator and complete line").toBe(true);
    expect(io.events.indexOf("file-sync")).toBeGreaterThan(io.events.lastIndexOf("file-write"));
    expect(io.events.at(-1)).toBe("file-close");
    expect(io.events).not.toContain("directory-sync");
  });

  it("inspects and appends to the same descriptor if the pathname is retargeted after open", () => {
    seed("{");
    io.replaceAfterOpen = true;
    append();

    expect(io.reads).toEqual([{ fd: io.appendFd, length: 1, position: 0 }]);
    expect(readFileSync(`${io.target}.opened`).equals(Buffer.from(`{\n${LINE}`)), "separator follows the opened file's tail").toBe(true);
    expect(readFileSync(io.target, "utf8") === "replacement\n", "replacement path is untouched").toBe(true);
  });

  it("fsyncs a new file and then its directory before returning, without reading an empty tail", () => {
    append();
    expect(io.reads).toHaveLength(0);
    expect(io.events).toEqual([
      "file-open", "file-stat", "file-write", "file-sync", "file-close",
      "directory-open", "directory-sync", "directory-close"
    ]);
    expect(readFileSync(io.target).equals(Buffer.from(LINE)), "new file contains only the serialized line").toBe(true);
  });

  it.each(["", "{}\n"])("does not add a separator to an empty or LF-terminated log %#", (prior) => {
    seed(prior);
    append();
    expect(readFileSync(io.target).equals(Buffer.from(`${prior}${LINE}`)), "control append adds no extra separator").toBe(true);
    expect(io.reads).toHaveLength(prior.length === 0 ? 0 : 1);
    expect(io.events).toContain("file-sync");
    expect(io.events).not.toContain("directory-sync");
  });

  it.each(["file-open", "file-stat", "file-read", "file-write", "file-sync", "file-close"])(
    "propagates %s failure without acknowledging success",
    (fault) => {
      seed("{");
      io.fault = fault;
      expect(caught(append) === io.failure, "original I/O error propagates").toBe(true);
      expect(io.opened.size).toBe(0);
      if (fault !== "file-open") expect(io.events.at(-1)).toBe("file-close");
      if (["file-open", "file-stat", "file-read", "file-write"].includes(fault)) {
        expect(readFileSync(io.target, "utf8") === "{", "pre-write failure preserves existing bytes").toBe(true);
        expect(io.events).not.toContain("file-sync");
      }
      expect(io.events).not.toContain("directory-sync");
    }
  );

  it("rejects an incomplete tail inspection before any write", () => {
    seed("{");
    io.zeroRead = true;
    expect(caught(append) instanceof Error, "incomplete tail read is not acknowledged").toBe(true);
    expect(io.events).not.toContain("file-write");
    expect(io.events).not.toContain("file-sync");
    expect(io.events.at(-1)).toBe("file-close");
    expect(readFileSync(io.target, "utf8") === "{", "incomplete inspection preserves bytes").toBe(true);
  });

  it("does not roll back a partial failed append and separates the next acknowledged record", () => {
    seed("{");
    io.maxWrite = 2;
    io.throwAfterWrites = 1;
    expect(caught(append) === io.failure, "partial-write error propagates").toBe(true);
    const partial = readFileSync(io.target);
    expect(partial.equals(Buffer.from("{\n{")), "partial append remains on disk without rollback").toBe(true);
    expect(io.events).not.toContain("file-sync");
    expect(io.opened.size).toBe(0);

    io.maxWrite = Infinity;
    io.throwAfterWrites = Infinity;
    append();
    expect(readFileSync(io.target).equals(Buffer.concat([partial, Buffer.from(`\n${LINE}`)])), "next append preserves and separates the failed tail").toBe(true);
    expect(createManagedMemoryStore({ rootDir: root }).loadNodeOps()).toEqual([RECORD]);
  });

  it.each(["directory-open", "directory-sync"])("retains best-effort handling of %s failure", (fault) => {
    io.fault = fault;
    append();
    expect(io.events).toContain("file-sync");
    expect(io.opened.size).toBe(0);
    expect(createManagedMemoryStore({ rootDir: root }).loadNodeOps()).toEqual([RECORD]);
  });

  it("preserves directory-close error propagation after a durable new-file append", () => {
    io.fault = "directory-close";
    expect(caught(append) === io.failure, "directory close error propagates").toBe(true);
    expect(io.events).toContain("file-sync");
    expect(io.events).toContain("directory-sync");
    expect(io.opened.size).toBe(0);
  });

  it("propagates serialization errors without opening the log", () => {
    const record = { ...RECORD };
    Object.defineProperty(record, "toJSON", { value: () => { throw io.failure; } });
    expect(caught(() => createManagedMemoryStore({ rootDir: root }).appendNodeOp(record)) === io.failure,
      "serialization error propagates unchanged").toBe(true);
    expect(io.events).toHaveLength(0);
  });
});
