import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { acquireStudioExportLock } from "./studio-export-lock.js";
import { writeStudioTokenFile } from "./token-file.js";

const fault = vi.hoisted(() => ({ at: "" }));
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  const fail = () => {
    throw Object.assign(new Error("ST4 injected filesystem failure"), { code: "EIO" });
  };
  return {
    ...actual,
    writeFileSync: (
      file: Parameters<typeof actual.writeFileSync>[0],
      data: Parameters<typeof actual.writeFileSync>[1],
      options: Parameters<typeof actual.writeFileSync>[2],
    ) => {
      if (fault.at === "owner-write" && typeof file === "number") fail();
      actual.writeFileSync(file, data, options);
      if (fault.at === "export-write" && typeof file === "string" && file.endsWith(".tmp")) fail();
    },
    chmodSync: (
      file: Parameters<typeof actual.chmodSync>[0],
      mode: Parameters<typeof actual.chmodSync>[1],
    ) => {
      if (
        typeof file === "string" &&
        ((fault.at === "export-mode" && file.endsWith(".tmp")) ||
          (fault.at === "owner-mode" && file.endsWith(".pending")))
      )
        fail();
      actual.chmodSync(file, mode);
    },
    fsyncSync: (fd: number) => {
      if (fault.at === "owner-sync") fail();
      actual.fsyncSync(fd);
    },
    renameSync: (
      from: Parameters<typeof actual.renameSync>[0],
      to: Parameters<typeof actual.renameSync>[1],
    ) => {
      if (
        typeof from === "string" &&
        ((fault.at === "export-rename" && from.endsWith(".tmp")) ||
          (fault.at === "owner-publish" && from.endsWith(".pending")))
      )
        fail();
      actual.renameSync(from, to);
      if (fault.at === "after-rename" && typeof from === "string" && from.endsWith(".tmp")) fail();
    },
  };
});
const roots: string[] = [];
afterEach(() => {
  fault.at = "";
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "ref2203-st4-release-"));
  roots.push(root);
  const file = path.join(root, "export");
  return { root, file, lock: `${file}.lock` };
}
function failed(file: string, needle: string, errno?: string) {
  try {
    writeStudioTokenFile(file, needle);
    return false;
  } catch (error) {
    return (
      error instanceof Error &&
      error.message.includes("could not be written") &&
      (errno === undefined || error.message.includes(`(${errno})`)) &&
      !error.message.includes(needle)
    );
  }
}

describe("studio export lock: write failures and release", () => {
  it("ST4-F01", () => {
    const f = fixture();
    const value = randomUUID();
    const cleanup = writeStudioTokenFile(f.file, value);
    const entries = readdirSync(f.root);
    expect(
      entries.length === 1 &&
        entries[0] === "export" &&
        readFileSync(f.file, "utf8").trim() === value,
      "ST4 successful write leaves no sidecar or temporary entry",
    ).toBe(true);
    cleanup();
    cleanup();
    expect(
      readdirSync(f.root).length === 0,
      "ST4 successful cleanup releases its sidecar and is idempotent",
    ).toBe(true);
  });

  it("ST4-F02", () => {
    const f = fixture();
    const value = randomUUID();
    expect(
      failed(path.join(f.root, "missing", "export"), value, "ENOENT") &&
        readdirSync(f.root).length === 0,
      "ST4 missing parent preserves trunk diagnostic without leaving a sidecar",
    ).toBe(true);
    const taken = path.join(f.root, "taken");
    mkdirSync(taken);
    expect(failed(taken, value), "ST4 directory target reports a write failure").toBe(true);
    const entries = readdirSync(f.root);
    expect(
      entries.length === 1 && entries[0] === "taken" && readdirSync(taken).length === 0,
      "ST4 directory-target failure leaves only the untouched directory",
    ).toBe(true);
  });

  it("ST4-F03", () => {
    const f = fixture();
    const target = path.join(f.root, "target");
    const value = randomUUID();
    writeFileSync(target, value);
    symlinkSync(target, f.file);
    let refused = false;
    try {
      writeStudioTokenFile(f.file, randomUUID());
    } catch (error) {
      refused = error instanceof Error && error.message.includes("is a symbolic link");
    }
    expect(
      refused &&
        readFileSync(target, "utf8") === value &&
        readdirSync(f.root).length === 2 &&
        !existsSync(f.lock),
      "ST4 early symbolic-link refusal releases only its own sidecar",
    ).toBe(true);
  });

  for (const [id, at] of [
    ["ST4-F04", "owner-mode"],
    ["ST4-F05", "owner-write"],
    ["ST4-F06", "owner-sync"],
    ["ST4-F07", "owner-publish"],
    ["ST4-F08", "export-write"],
    ["ST4-F09", "export-mode"],
    ["ST4-F10", "export-rename"],
  ] as const)
    it(id, () => {
      const f = fixture();
      const value = randomUUID();
      fault.at = at;
      expect(
        failed(f.file, value, "EIO"),
        "ST4 injected failure reports a value-free write error",
      ).toBe(true);
      expect(
        readdirSync(f.root).length === 0,
        "ST4 acquisition and publication failure paths leave no owned sidecar or temp",
      ).toBe(true);
    });

  it("ST4-F11", () => {
    const f = fixture();
    const value = randomUUID();
    fault.at = "after-rename";
    expect(failed(f.file, value, "EIO"), "ST4 post-publication fault is reported").toBe(true);
    const entries = readdirSync(f.root);
    expect(
      entries.length === 1 &&
        entries[0] === "export" &&
        readFileSync(f.file, "utf8").trim() === value,
      "ST4 post-publication failure releases the lock without removing published data",
    ).toBe(true);
  });

  it("ST4-F12", () => {
    const f = fixture();
    const release = acquireStudioExportLock(f.lock);
    const entry = readdirSync(f.lock)[0]!;
    const moved = path.join(f.root, "held");
    renameSync(f.lock, moved);
    mkdirSync(f.lock);
    const record = readFileSync(path.join(moved, entry), "utf8");
    writeFileSync(path.join(f.lock, entry), record);
    release();
    release();
    expect(
      existsSync(path.join(f.lock, entry)) && existsSync(path.join(moved, entry)),
      "ST4 release checks directory identity even if an entry name was copied",
    ).toBe(true);
  });

  it("ST4-F13", () => {
    const f = fixture();
    const firstCleanup = writeStudioTokenFile(f.file, randomUUID());
    const value = randomUUID();
    const nextCleanup = writeStudioTokenFile(f.file, value);
    firstCleanup();
    expect(
      readFileSync(f.file, "utf8").trim() === value && !existsSync(f.lock),
      "ST4 older cleanup preserves the later inode and releases its own lock",
    ).toBe(true);
    nextCleanup();
    expect(readdirSync(f.root).length === 0, "ST4 later generation still cleans up normally").toBe(
      true,
    );
  });

  it("ST4-F14", () => {
    const f = fixture();
    const release = acquireStudioExportLock(f.lock);
    const entry = readdirSync(f.lock)[0]!;
    let refused = false;
    try {
      writeStudioTokenFile(f.file, randomUUID());
    } catch (error) {
      refused = (error as NodeJS.ErrnoException).code === "EEXIST";
    }
    const entries = readdirSync(f.root);
    expect(
      refused &&
        entries.length === 1 &&
        entries[0] === "export.lock" &&
        existsSync(path.join(f.lock, entry)),
      "ST4 failed acquisition cleans only staging and retains the active lock",
    ).toBe(true);
    release();
    expect(
      readdirSync(f.root).length === 0,
      "ST4 the active holder retains its release authority",
    ).toBe(true);
  });
});
