import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { mcpTokenStorePath, setMcpToken } from "./mcp-token-store.js";
import { assertPrivateDirectory, PrivateFileUnsafePathError, PrivateFileWriteError } from "./private-file-write.js";

const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
const probe = vi.hoisted(() => ({
  active: false, home: "", file: "", lock: "", fault: "", hits: 0,
  opens: 0, closes: 0, directoryFlags: false, lockAttempts: 0, reads: 0,
  readsLocked: true, safeReadFlags: true, swapLock: false, lockSwaps: 0,
  fds: new Map<number, string>()
}));

// Faults only refuse or change metadata at the existing filesystem boundary.
// Real descriptor reads, lock directories and inode comparisons remain in use.
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const wrap = <T extends (...args: never[]) => unknown>(name: string, operation: T): T =>
    new Proxy(operation, {
      apply(target, receiver, args) {
        if (!probe.active) return Reflect.apply(target, receiver, args);
        const first = args[0];
        const opened = typeof first === "number" ? probe.fds.get(first) : undefined;
        if (name === "mkdirSync" && first === probe.lock) probe.lockAttempts += 1;
        const result = Reflect.apply(target, receiver, args);
        if (name === "openSync") {
          probe.opens += 1;
          probe.fds.set(result, first);
          const flags = args[1] as number;
          if (first === probe.home) {
            const required = actual.constants.O_DIRECTORY | actual.constants.O_NOFOLLOW;
            probe.directoryFlags = (flags & required) === required &&
              (flags & (actual.constants.O_WRONLY | actual.constants.O_RDWR)) === 0;
          }
          if (first === probe.file) {
            const required = actual.constants.O_NOFOLLOW | actual.constants.O_NONBLOCK;
            probe.safeReadFlags &&= (flags & required) === required &&
              (flags & (actual.constants.O_WRONLY | actual.constants.O_RDWR)) === 0;
          }
        }
        if (name === "closeSync") {
          probe.closes += 1;
          probe.fds.delete(first);
          if (probe.fault === "close") { probe.hits += 1; throw new Error("PD-INJECTED"); }
        }
        if ((name === "lstatSync" && first === probe.home && probe.fault === "path-owner") ||
            (name === "fstatSync" && opened === probe.home && probe.fault.startsWith("fd-"))) {
          probe.hits += 1;
          const info = result as fs.Stats;
          const changed = probe.fault === "fd-mode" ? { mode: 0o40755 } :
            probe.fault === "fd-inode" ? { ino: info.ino + 1 } : { uid: process.getuid!() + 1 };
          return Object.assign(Object.create(Object.getPrototypeOf(info)), info, changed);
        }
        if (name === "readFileSync" && opened === probe.file) {
          probe.reads += 1;
          probe.readsLocked &&= actual.existsSync(probe.lock) && actual.lstatSync(probe.lock).isDirectory();
          if (probe.swapLock) {
            probe.swapLock = false;
            actual.renameSync(probe.lock, `${probe.lock}-owned`);
            actual.mkdirSync(probe.lock, { mode: 0o700 });
            probe.lockSwaps += 1;
          }
        }
        return result;
      }
    });
  return {
    ...actual, openSync: wrap("openSync", actual.openSync), closeSync: wrap("closeSync", actual.closeSync),
    lstatSync: wrap("lstatSync", actual.lstatSync), fstatSync: wrap("fstatSync", actual.fstatSync),
    mkdirSync: wrap("mkdirSync", actual.mkdirSync), readFileSync: wrap("readFileSync", actual.readFileSync)
  };
});

function attempt(operation: () => unknown): unknown {
  probe.active = true;
  try { operation(); return undefined; } catch (error) { return error; }
  finally { probe.active = false; }
}

// Linux/macOS exercise real POSIX directories; the Windows row asserts refusal before I/O.
describe.skipIf(process.platform === "win32")("PD", () => {
  let root: string;
  let home: string;
  let env: NodeJS.ProcessEnv;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(tmpdir(), "omega-private-directory-"));
    home = path.join(root, "home");
    fs.mkdirSync(home, { mode: 0o700 });
    env = { OMEGA_HOME: home };
    const file = mcpTokenStorePath(env);
    Object.assign(probe, { active: false, home, file, lock: `${file}.lock`, fault: "", hits: 0,
      opens: 0, closes: 0, directoryFlags: false, lockAttempts: 0, reads: 0,
      readsLocked: true, safeReadFlags: true, swapLock: false, lockSwaps: 0 });
    probe.fds.clear();
  });
  afterEach(() => {
    probe.active = false;
    Object.defineProperty(process, "platform", platformDescriptor);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const save = (): unknown => setMcpToken({
    server: "case", accessToken: new RedactedSecret(["fixture", randomUUID()].join("-"), "case"),
    tokenUrl: "http://127.0.0.1/token", clientId: "case", updatedAt: new Date(0).toISOString(), source: "login"
  }, env);
  const unsafe = (error: unknown): boolean => error instanceof PrivateFileUnsafePathError &&
    error.code === "PRIVATE_FILE_UNSAFE_PATH" && error.message === "Private file path is not safe.";

  it("PD-1", () => {
    fs.writeFileSync(probe.file, "{}", { mode: 0o600 });
    expect(attempt(() => assertPrivateDirectory(home)) === undefined, "PD-1: safe directory accepted").toBe(true);
    expect(probe.opens === 1 && probe.closes === 1 && probe.directoryFlags,
      "PD-1: only the directory is opened read-only without following links and closed").toBe(true);
    expect(probe.reads === 0 && probe.fds.size === 0, "PD-1: no child bytes read or descriptors retained").toBe(true);
  });

  for (const fault of ["path-owner", "fd-owner", "fd-mode", "fd-inode", "close"]) {
    it(`PD-2-${fault}`, () => {
      probe.fault = fault;
      expect(unsafe(attempt(() => assertPrivateDirectory(home))), "PD-2: typed value-free refusal").toBe(true);
      expect(probe.hits > 0 && probe.opens === probe.closes, "PD-2: fault exercised and descriptor closed").toBe(true);
      expect(probe.reads === 0, "PD-2: no child read").toBe(true);
    });
  }

  for (const shape of ["missing", "mode", "symlink", "file"]) {
    it(`PD-3-${shape}`, () => {
      if (shape === "mode") fs.chmodSync(home, 0o755);
      else {
        fs.rmdirSync(home);
        if (shape === "symlink") fs.symlinkSync(root, home);
        if (shape === "file") fs.writeFileSync(home, "{}", { mode: 0o600 });
      }
      expect(unsafe(attempt(() => assertPrivateDirectory(home))), "PD-3: unsafe or absent parent refused").toBe(true);
      expect(probe.opens === 0 && probe.lockAttempts === 0, "PD-3: refusal precedes open or mutation").toBe(true);
    });
  }

  it("PD-4", () => {
    Object.defineProperty(process, "platform", { ...platformDescriptor, value: "win32" });
    expect(attempt(() => assertPrivateDirectory(home)), "PD-4: Windows accepts a real directory").toBeUndefined();
    expect(probe.opens === 0 && probe.closes === 0, "PD-4: no POSIX descriptor effects").toBe(true);
  });

  for (const fault of ["path-owner", "fd-owner", "fd-mode", "fd-inode", "close"]) {
    it(`PD-5-${fault}`, () => {
      probe.fault = fault;
      expect(unsafe(attempt(save)), "PD-5: unsafe parent refused by token save").toBe(true);
      expect(probe.hits > 0 && probe.lockAttempts === 0 && probe.reads === 0,
        "PD-5: directory validated before lock creation or token read").toBe(true);
      expect(fs.readdirSync(home).length === 0, "PD-5: namespace remains empty").toBe(true);
    });
  }

  it("PD-6", () => {
    fs.writeFileSync(probe.file, "{}", { mode: 0o600 });
    expect(attempt(save) === undefined, "PD-6: save succeeds").toBe(true);
    expect(probe.reads === 1 && probe.readsLocked && probe.safeReadFlags,
      "PD-6: single verified descriptor read occurs under the lock").toBe(true);
    expect(probe.lockAttempts === 1 && !fs.existsSync(probe.lock), "PD-6: owned lock released").toBe(true);
  });

  it("PD-7", () => {
    fs.writeFileSync(probe.file, "{}", { mode: 0o600 });
    fs.mkdirSync(probe.lock, { mode: 0o700 });
    const before = fs.lstatSync(probe.lock);
    expect(attempt(save) instanceof PrivateFileWriteError, "PD-7: contention or crash-left lock refuses").toBe(true);
    const after = fs.lstatSync(probe.lock);
    expect(before.dev === after.dev && before.ino === after.ino && probe.reads === 0,
      "PD-7: lock is never stolen and no token bytes are read").toBe(true);
  });

  it("PD-8", () => {
    fs.writeFileSync(probe.file, "{}", { mode: 0o600 });
    probe.swapLock = true;
    expect(attempt(save) instanceof PrivateFileWriteError, "PD-8: replaced lock refuses release").toBe(true);
    expect(probe.lockSwaps === 1 && fs.existsSync(probe.lock) && fs.existsSync(`${probe.lock}-owned`),
      "PD-8: release never removes the replacement lock").toBe(true);
  });
});
