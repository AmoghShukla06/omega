import {
  closeSync,
  ftruncateSync,
  fsyncSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  appendJsonlSync,
  readJsonlSync,
  renameSyncWithRetry,
  runWithPersistenceSyncIoForTest,
  writeJsonAtomicSync,
  type PersistenceSyncIoForTesting
} from "./harness-os/runtime/persistence.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("runtime persistence durability", () => {
  it("keeps shared persistence writes synchronous but barrier-free by default", () => {
    const root = scratchRoot();
    const appendPath = path.join(root, "fast.jsonl");
    const appendEvents: string[] = [];

    runWithPersistenceSyncIoForTest(recordingIo(appendPath, appendEvents), () => {
      appendJsonlSync(appendPath, { seq: 0 });
    });
    expect(appendEvents).toEqual(["open:file", "write:file", "close:file"]);

    const snapshotPath = path.join(root, "fast.json");
    const snapshotEvents: string[] = [];
    runWithPersistenceSyncIoForTest(recordingIo(snapshotPath, snapshotEvents), () => {
      writeJsonAtomicSync(snapshotPath, { seq: 0 });
    });
    expect(snapshotEvents).toEqual(["open:temp", "write:temp", "close:temp", "rename"]);
  });

  it("fsyncs append data before success and syncs the parent only for first creation", () => {
    const root = scratchRoot();
    const filePath = path.join(root, "tasks.jsonl");
    const events: string[] = [];
    const io = recordingIo(filePath, events);

    runWithPersistenceSyncIoForTest(io, () => {
      appendJsonlSync(filePath, { seq: 0 }, { durable: true });
      events.push("success");
    });

    expect(events).toEqual([
      "open:file",
      "write:file",
      "fsync:file",
      "close:file",
      "open:directory",
      "fsync:directory",
      "close:directory",
      "success"
    ]);
    expect(statSync(filePath).mode & 0o777).toBe(0o600);

    events.length = 0;
    runWithPersistenceSyncIoForTest(io, () => {
      appendJsonlSync(filePath, { seq: 1 }, { durable: true });
      events.push("success");
    });

    expect(events).toEqual(["open:file", "write:file", "fsync:file", "close:file", "success"]);
    expect(readFileSync(filePath, "utf8")).toBe('{"seq":0}\n{"seq":1}\n');
  });

  it.each(["creation", "replacement"] as const)(
    "fsyncs file data and parent metadata for atomic %s",
    (operation) => {
      const root = scratchRoot();
      const filePath = path.join(root, "snapshot.json");
      if (operation === "replacement") {
        writeFileSync(filePath, '{"old":true}\n', { mode: 0o644 });
      }
      const events: string[] = [];
      const io = recordingIo(filePath, events);

      runWithPersistenceSyncIoForTest(io, () => {
        writeJsonAtomicSync(filePath, { current: true }, { durable: true });
        events.push("success");
      });

      expect(events).toEqual([
        "open:temp",
        "write:temp",
        "fsync:temp",
        "close:temp",
        "rename",
        "open:directory",
        "fsync:directory",
        "close:directory",
        "success"
      ]);
      expect(readFileSync(filePath, "utf8")).toBe('{"current":true}\n');
      expect(statSync(filePath).mode & 0o777).toBe(0o600);
    }
  );

  it("closes append file and directory descriptors when either fsync fails", () => {
    const root = scratchRoot();
    const filePath = path.join(root, "file-failure.jsonl");
    const fileEvents: string[] = [];
    const fileIo = recordingIo(filePath, fileEvents, { failFsync: "file" });

    expect(() =>
      runWithPersistenceSyncIoForTest(fileIo, () => appendJsonlSync(filePath, { seq: 0 }, { durable: true }))
    ).toThrow("fsync failed for file");
    expect(fileEvents).toEqual(["open:file", "write:file", "fsync:file", "close:file"]);

    const directoryFailurePath = path.join(root, "directory-failure.jsonl");
    const directoryEvents: string[] = [];
    const directoryIo = recordingIo(directoryFailurePath, directoryEvents, { failFsync: "directory" });

    expect(() =>
      runWithPersistenceSyncIoForTest(directoryIo, () =>
        appendJsonlSync(directoryFailurePath, { seq: 0 }, { durable: true })
      )
    ).toThrow("fsync failed for directory");
    expect(directoryEvents).toEqual([
      "open:file",
      "write:file",
      "fsync:file",
      "close:file",
      "open:directory",
      "fsync:directory",
      "close:directory"
    ]);
  });

  it("closes and removes an atomic temp file when its fsync fails", () => {
    const root = scratchRoot();
    const filePath = path.join(root, "snapshot.json");
    const events: string[] = [];
    const io = recordingIo(filePath, events, { failFsync: "temp" });

    expect(() =>
      runWithPersistenceSyncIoForTest(io, () =>
        writeJsonAtomicSync(filePath, { current: true }, { durable: true })
      )
    ).toThrow("fsync failed for temp");
    expect(events).toEqual(["open:temp", "write:temp", "fsync:temp", "close:temp", "unlink:temp"]);
    expect(readdirSync(root)).toEqual([]);
  });

  it("retries transient Windows rename failures and then succeeds", () => {
    let attempts = 0;
    const io = {
      renameSync: () => {
        attempts += 1;
        if (attempts < 3) throw Object.assign(new Error("sharing violation"), { code: "EPERM" });
      }
    } as PersistenceSyncIoForTesting;

    renameSyncWithRetry("from", "to", { platform: "win32", totalMs: 100, delayMs: 0 }, io);

    expect(attempts).toBe(3);
  });

  it("does not retry rename failures on non-Windows platforms", () => {
    let attempts = 0;
    const io = {
      renameSync: () => {
        attempts += 1;
        throw Object.assign(new Error("permission denied"), { code: "EACCES" });
      }
    } as PersistenceSyncIoForTesting;

    expect(() => renameSyncWithRetry("from", "to", { platform: "linux", totalMs: 100, delayMs: 0 }, io)).toThrow("permission denied");
    expect(attempts).toBe(1);
  });

  it("retains tolerant torn-tail loading", () => {
    const root = scratchRoot();
    const filePath = path.join(root, "torn.jsonl");
    writeFileSync(filePath, '{"seq":0}\n{"seq":', { mode: 0o600 });

    expect(readJsonlSync<{ seq: number }>(filePath)).toEqual({ records: [{ seq: 0 }], skipped: 1 });
  });
});

type DescriptorLabel = "file" | "temp" | "directory";

function recordingIo(
  targetPath: string,
  events: string[],
  options: { readonly failFsync?: DescriptorLabel } = {}
): PersistenceSyncIoForTesting {
  const labels = new Map<number, DescriptorLabel>();

  return {
    openSync(filePath, flags, mode) {
      const fd = openSync(filePath, flags, mode);
      const label = labelPath(targetPath, filePath);
      labels.set(fd, label);
      events.push(`open:${label}`);
      return fd;
    },
    writeSync(fd, data, offset, length) {
      events.push(`write:${requireLabel(labels, fd)}`);
      return writeSync(fd, data, offset, length);
    },
    fsyncSync(fd) {
      const label = requireLabel(labels, fd);
      events.push(`fsync:${label}`);
      if (options.failFsync === label) {
        throw new Error(`fsync failed for ${label}`);
      }
      fsyncSync(fd);
    },
    ftruncateSync(fd, length) {
      events.push(`truncate:${requireLabel(labels, fd)}`);
      ftruncateSync(fd, length);
    },
    closeSync(fd) {
      events.push(`close:${requireLabel(labels, fd)}`);
      try {
        closeSync(fd);
      } finally {
        labels.delete(fd);
      }
    },
    renameSync(oldPath, newPath) {
      events.push("rename");
      renameSync(oldPath, newPath);
    },
    unlinkSync(filePath) {
      events.push(`unlink:${labelPath(targetPath, filePath)}`);
      unlinkSync(filePath);
    }
  };
}

function labelPath(targetPath: string, filePath: string): DescriptorLabel {
  if (filePath === targetPath) return "file";
  if (filePath === path.dirname(targetPath)) return "directory";
  return "temp";
}

function requireLabel(labels: ReadonlyMap<number, DescriptorLabel>, fd: number): DescriptorLabel {
  const label = labels.get(fd);
  if (label === undefined) throw new Error(`Unexpected descriptor: ${fd}`);
  return label;
}

function scratchRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), "omega-runtime-persistence-"));
  roots.push(root);
  return root;
}
