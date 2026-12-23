import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { getMcpSecret, mcpSecretsPath, setMcpSecret } from "./mcp-secrets.js";
import { getMcpToken, mcpTokenStorePath, setMcpToken } from "./mcp-token-store.js";
import * as privateWriter from "./private-file-write.js";

const realPlatform = process.platform;
const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
const dpapiPrefix = "omega-dpapi:";
const probe = vi.hoisted(() => ({
  observe: false, effects: 0, moveParent: "", movedParent: "", moveHits: 0,
  bytesBeforeMove: false, needle: "", replaceStage: "", movedStage: "", replacement: "", stageHits: 0,
  dpapiCalls: 0, scripts: [] as string[]
}));

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawnSync: (_file: string, args: readonly string[], options: { readonly input?: Uint8Array }) => {
    const input = Buffer.from(options.input ?? []);
    const unprotect = (args[args.length - 1] ?? "").includes("Unprotect");
    probe.dpapiCalls += 1;
    probe.scripts.push(args[args.length - 1] ?? "");
    const stdout = unprotect
      ? input.subarray(Buffer.byteLength("omega-dpapi:"))
      : Buffer.concat([Buffer.from("omega-dpapi:"), input]);
    return { pid: 0, output: [null, stdout, Buffer.alloc(0)], stdout, stderr: Buffer.alloc(0), status: 0, signal: null };
  }
}));

// Reuse the existing node:fs import-boundary seam; all operations still use real
// files. The late rename injects a namespace failure, never a successful write path.
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const wrap = <T extends (...args: never[]) => unknown>(name: string, operation: T): T =>
    new Proxy(operation, {
      apply(target, receiver, args) {
        if (probe.observe) probe.effects += 1;
        const result = Reflect.apply(target, receiver, args);
        if (name === "writeFileSync" && typeof args[0] === "number" && probe.replaceStage) {
          const parent = probe.replaceStage;
          probe.replaceStage = "";
          const entry = actual.readdirSync(parent).find((name) => name.startsWith(".private-"));
          if (entry === undefined) throw new Error("W-INJECTED");
          const staged = path.join(parent, entry);
          actual.renameSync(staged, probe.movedStage);
          actual.writeFileSync(staged, probe.replacement, { mode: 0o600 });
          probe.stageHits += 1;
          throw new Error("W-INJECTED");
        }
        if (name === "writeFileSync" && typeof args[0] === "number" && probe.moveParent) {
          const parent = probe.moveParent;
          probe.moveParent = "";
          // Confirm real staging bytes exist BEFORE changing the parent's name.
          probe.bytesBeforeMove = actual.fstatSync(args[0]).size > 0 &&
            actual.readdirSync(parent).some((entry) => {
              const file = path.join(parent, entry);
              return actual.lstatSync(file).isFile() && actual.readFileSync(file, "utf8").includes(probe.needle);
            });
          actual.renameSync(parent, probe.movedParent);
          actual.mkdirSync(parent, { mode: 0o700 });
          probe.moveHits += 1;
        }
        return result;
      }
    });
  return {
    ...actual,
    mkdirSync: wrap("mkdirSync", actual.mkdirSync),
    openSync: wrap("openSync", actual.openSync),
    fchmodSync: wrap("fchmodSync", actual.fchmodSync),
    writeFileSync: wrap("writeFileSync", actual.writeFileSync),
    fsyncSync: wrap("fsyncSync", actual.fsyncSync),
    renameSync: wrap("renameSync", actual.renameSync),
    unlinkSync: wrap("unlinkSync", actual.unlinkSync)
  };
});

function caught(operation: () => void): unknown {
  probe.observe = true;
  try { operation(); return undefined; } catch (error) { return error; }
  finally { probe.observe = false; }
}

function filesUnder(directory: string): string[] {
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory).flatMap((name) => {
    const entry = path.join(directory, name);
    const info = fs.lstatSync(entry);
    return info.isDirectory() ? filesUnder(entry) : [entry];
  });
}

const stores = [
  {
    file: mcpSecretsPath,
    save: (value: string, name: string, env: NodeJS.ProcessEnv) => setMcpSecret(name, value, env),
    read: (name: string, env: NodeJS.ProcessEnv) => getMcpSecret(name, env)
  },
  {
    file: mcpTokenStorePath,
    save: (value: string, name: string, env: NodeJS.ProcessEnv) => setMcpToken({
      server: name, accessToken: new RedactedSecret(value, "case-value"),
      tokenUrl: "http://127.0.0.1/token", clientId: "case-client",
      updatedAt: new Date(0).toISOString(), source: "login"
    }, env),
    read: (name: string, env: NodeJS.ProcessEnv) => getMcpToken(name, env)?.accessToken.reveal()
  }
] as const;

describe("W", () => {
  let root: string;
  let needle: string;
  let key: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(tmpdir(), "omega-private-win-"));
    needle = ["fixture", randomUUID(), randomUUID()].join("-");
    key = ["case", randomUUID()].join("-");
    Object.assign(probe, { observe: false, effects: 0, moveParent: "", movedParent: "",
      moveHits: 0, bytesBeforeMove: false, needle, replaceStage: "", movedStage: "", replacement: "", stageHits: 0,
      dpapiCalls: 0, scripts: [] });
  });
  afterEach(() => {
    // Restore the actual descriptor, including all flags, even after assertion failure.
    Object.defineProperty(process, "platform", platformDescriptor);
    probe.observe = false;
    probe.moveParent = "";
    probe.replaceStage = "";
    probe.replacement = "";
    probe.needle = "";
    fs.rmSync(root, { recursive: true, force: true });
  });
  const stubWindows = (): void => { Object.defineProperty(process, "platform", { ...platformDescriptor, value: "win32" }); };
  const noNeedle = (directory: string): boolean => filesUnder(directory).every((file) =>
    fs.lstatSync(file).isFile() && !fs.readFileSync(file, "utf8").includes(needle));

  it("W-1", () => {
    stubWindows();
    const absent = path.join(root, "absent");
    const absentFile = path.join(absent, "case.json");
    privateWriter.writePrivateFileAtomic(absentFile, needle);
    expect(fs.readFileSync(absentFile).toString().startsWith(dpapiPrefix), "W-1: persisted bytes are protected").toBe(true);
    expect(probe.dpapiCalls).toBe(1);
    expect(privateWriter.readPrivateFile(absentFile)).toBe(needle);
    const replacement = `${needle}-replacement`;
    privateWriter.writePrivateFileAtomic(absentFile, replacement);
    expect(privateWriter.readPrivateFile(absentFile)).toBe(replacement);
    expect(probe.dpapiCalls).toBe(4);
    // Windows PowerShell 5.1 only finds ProtectedData after loading System.Security.
    expect(probe.scripts.every((script) => script.startsWith("Add-Type -AssemblyName System.Security\n"))).toBe(true);
  });

  it("W-2", () => {
    stubWindows();
    const home = path.join(root, "home");
    const env = { OMEGA_HOME: home };
    for (const store of stores) {
      store.save(needle, key, env);
      expect(store.read(key, env)).toBe(needle);
    }
    expect(probe.dpapiCalls).toBe(4);
  });

  it("W-3", () => {
    stubWindows();
    const file = path.join(root, "screened", "case.json");
    let screened = "";
    privateWriter.writePrivateFileAtomic(file, needle, { screen: (bytes) => { screened = Buffer.from(bytes).toString("utf8"); } });
    expect(screened).toBe(needle);
    expect(privateWriter.readPrivateFile(file)).toBe(needle);
  });

  it.skipIf(realPlatform === "win32")("W-5", () => {
    const parent = path.join(root, "original");
    const moved = path.join(root, "renamed");
    fs.mkdirSync(parent, { mode: 0o700 });
    probe.moveParent = parent;
    probe.movedParent = moved;
    const error = caught(() => privateWriter.writePrivateFileAtomic(path.join(parent, "case.json"), needle));
    expect.soft(probe.moveHits === 1, "W-5: late rename exercised once").toBe(true);
    expect.soft(probe.bytesBeforeMove, "W-5: staging bytes precede rename").toBe(true);
    expect.soft(error instanceof privateWriter.PrivateFileWriteError, "W-5: typed abort").toBe(true);
    expect.soft(noNeedle(parent) && noNeedle(moved), "W-5: no retained needle in either parent").toBe(true);
    expect.soft(filesUnder(root).every((file) => fs.lstatSync(file).isFile() && fs.statSync(file).size === 0),
      "W-5: any remaining file is empty").toBe(true);
  });

  it.skipIf(realPlatform === "win32")("W-6", () => {
    const parent = path.join(root, "original");
    fs.mkdirSync(parent, { mode: 0o700 });
    const moved = path.join(parent, "retained");
    const replacement = ["decoy", randomUUID()].join("-");
    probe.replaceStage = parent;
    probe.movedStage = moved;
    probe.replacement = replacement;
    const error = caught(() => privateWriter.writePrivateFileAtomic(path.join(parent, "case.json"), needle));
    const entries = fs.readdirSync(parent);
    const decoy = entries.find((name) => name.startsWith(".private-"));
    expect.soft(probe.stageHits === 1, "W-6: staging replacement exercised").toBe(true);
    expect.soft(error instanceof privateWriter.PrivateFileWriteError, "W-6: typed abort").toBe(true);
    expect.soft(fs.existsSync(moved) && fs.statSync(moved).size === 0, "W-6: original staging inode erased").toBe(true);
    expect.soft(decoy !== undefined && fs.readFileSync(path.join(parent, decoy), "utf8") === replacement,
      "W-6: replacement entry untouched").toBe(true);
    expect.soft(noNeedle(parent), "W-6: no retained secret bytes").toBe(true);
  });
});
