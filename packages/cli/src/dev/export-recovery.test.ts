import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildSync } from "esbuild";
import { afterEach, describe, expect, it } from "vitest";
import { writeStudioTokenFile } from "./token-file.js";

const roots: string[] = [];
const children: ChildProcess[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) await stop(child);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const ended = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  child.kill("SIGKILL"); // Only this test's exact owned child, never a PID pattern.
  await ended;
}
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "ref2203-lock-r2-"));
  roots.push(root);
  const file = path.join(root, "export");
  const moduleFile = path.join(root, "export-worker.mjs");
  // Bundle the actual production entry for a separate process, not a second lock implementation.
  const built = buildSync({
    entryPoints: [fileURLToPath(new URL("./token-file.ts", import.meta.url))],
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
    logLevel: "silent",
  });
  writeFileSync(moduleFile, built.outputFiles![0]!.contents, { flag: "wx", mode: 0o600 });
  return { root, file, moduleFile };
}
function holder(f: ReturnType<typeof fixture>, barrier?: { deadPid: number; gate: string }) {
  // Pause just after the REAL lock is acquired but before publication. Credentials are generated
  // in the child, not passed through argv, IPC or logs. No stdout/stderr is inherited.
  const source = `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import { randomUUID } from "node:crypto";
    const [moduleUrl, file, gate, deadPid] = process.argv.slice(1);
    const pause = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    if (gate) {
      const originalKill = process.kill.bind(process);
      process.kill = (pid, signal) => {
        if (pid === Number(deadPid) && signal === 0) {
          process.send("observed");
          while (!fs.existsSync(gate)) pause();
        }
        return originalKill(pid, signal);
      };
    }
    const originalWrite = fs.writeFileSync;
    fs.writeFileSync = (target, ...args) => {
      if (typeof target === "string" && target.startsWith(file.replace(/[^/]+$/, ".export.")) && target.endsWith(".tmp")) {
        process.send("held");
        for (;;) pause();
      }
      return originalWrite(target, ...args);
    };
    syncBuiltinESMExports();
    try {
      const { writeStudioTokenFile } = await import(moduleUrl);
      writeStudioTokenFile(file, randomUUID());
      process.send("unexpected");
    } catch (error) { process.send(error?.code === "EEXIST" ? "refused" : "failed"); }
  `;
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      source,
      pathToFileURL(f.moduleFile).href,
      f.file,
      barrier?.gate ?? "",
      String(barrier?.deadPid ?? ""),
    ],
    { stdio: ["ignore", "ignore", "ignore", "ipc"] },
  );
  children.push(child);
  const messages: string[] = [];
  const waiters = new Set<() => void>();
  child.on("message", (message) => {
    if (typeof message === "string") messages.push(message);
    for (const notify of waiters) notify();
  });
  child.on("error", () => {
    messages.push("failed");
    for (const notify of waiters) notify();
  });
  return {
    child,
    wait: (choices: readonly string[]) =>
      new Promise<string>((resolve) => {
        const timer = setTimeout(() => finish("timeout"), 10_000);
        const finish = (value: string) => {
          clearTimeout(timer);
          waiters.delete(check);
          resolve(value);
        };
        const check = () => {
          const value = messages.find((message) => choices.includes(message));
          if (value !== undefined) finish(value);
        };
        waiters.add(check);
        check();
      }),
  };
}
function refused(file: string, code = "EEXIST"): boolean {
  try {
    writeStudioTokenFile(file, randomUUID());
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === code;
  }
}
const outcomes = ["held", "refused", "failed", "unexpected"];

describe("studio export lock: real holder processes, contention and recovery", () => {
  it("D2-01", async () => {
    const f = fixture();
    const first = holder(f);
    expect(
      (await first.wait(outcomes)) === "held",
      "D2-01 holder reached real critical section",
    ).toBe(true);
    await stop(first.child);
    let cleanup: (() => void) | undefined;
    if (r4gNeedsConfirmation(f.file)) await r4gNativeRecovery(f.file);
    try {
      cleanup = writeStudioTokenFile(f.file, randomUUID());
    } catch {
      /* Assert only fixed facts. */
    }
    expect(
      process.platform === "linux" || process.platform === "darwin"
        ? cleanup !== undefined && existsSync(f.file)
        : cleanup === undefined && existsSync(`${f.file}.lock`),
      "D2-01 killed holder uses positive death proof or explicit generation confirmation",
    ).toBe(true);
    cleanup?.();
    expect(
      !existsSync(f.file) &&
        (process.platform === "linux" || process.platform === "darwin"
          ? !existsSync(`${f.file}.lock`)
          : existsSync(`${f.file}.lock`)),
      "D2-01 recovery cleanup or unsupported-platform refusal preserves the proper generation",
    ).toBe(true);
  }, 30_000);

  it("D2-02", async () => {
    const f = fixture();
    const value = randomUUID();
    const cleanup = writeStudioTokenFile(f.file, value);
    const live = holder(f);
    expect(
      (await live.wait(outcomes)) === "held",
      "D2-02 holder reached real critical section",
    ).toBe(true);
    expect(refused(f.file), "D2-02 live foreign holder refuses publication").toBe(true);
    let closed = true;
    try {
      cleanup();
    } catch {
      closed = false;
    }
    expect(
      closed && readFileSync(f.file, "utf8").trim() === value && existsSync(`${f.file}.lock`),
      "D2-02 contention leaves export intact without disrupting shutdown",
    ).toBe(true);
    let described = false;
    try {
      const entries = readdirSync(`${f.file}.lock`);
      const owner = JSON.parse(
        readFileSync(path.join(`${f.file}.lock`, entries[0]!), "utf8"),
      ) as Record<string, unknown>;
      described =
        entries.length === 1 &&
        owner.pid === live.child.pid &&
        typeof owner.createdAt === "number" &&
        typeof owner.startIdentity === "string" &&
        (typeof owner.bootId === "string" || owner.bootId === null);
    } catch {
      /* An r1 empty file is not a self-describing lock. */
    }
    expect(described, "D2-02 published lock includes complete owner identity").toBe(true);
  }, 30_000);

  it("D2-03", async () => {
    const f = fixture();
    const first = holder(f);
    expect(
      (await first.wait(outcomes)) === "held",
      "D2-03 original holder reached critical section",
    ).toBe(true);
    const deadPid = first.child.pid!;
    await stop(first.child);
    if (process.platform !== "linux" && process.platform !== "darwin") {
      expect(
        refused(f.file) && existsSync(`${f.file}.lock`),
        "D2-03 no automatic reclaim without boot or start identity",
      ).toBe(true);
      return;
    }
    if (r4gNeedsConfirmation(f.file)) {
      await r4gUnqualifiedContenders(f);
      return;
    }
    const gate = path.join(f.root, "reclaim-gate");
    const contenders = [holder(f, { deadPid, gate }), holder(f, { deadPid, gate })];
    const observed = await Promise.all(
      contenders.map((item) => item.wait(["observed", ...outcomes])),
    );
    expect(
      observed.every((state) => state === "observed"),
      "D2-03 both contenders observed the same abandoned owner",
    ).toBe(true);
    writeFileSync(gate, "go", { flag: "wx", mode: 0o600 });
    const results = await Promise.all(contenders.map((item) => item.wait(outcomes)));
    expect(
      results.filter((state) => state === "held").length === 1 &&
        results.filter((state) => state === "refused").length === 1,
      "D2-03 concurrent reclaim admits exactly one live holder",
    ).toBe(true);
    expect(refused(f.file), "D2-03 losing reclaimer cannot remove winning live lock").toBe(true);
  }, 30_000);

  it("D2-04", () => {
    const f = fixture();
    mkdirSync(`${f.file}.lock`, { mode: 0o700 });
    let cleanup: (() => void) | undefined;
    try {
      cleanup = writeStudioTokenFile(f.file, randomUUID());
    } catch {
      /* Fixed boolean below. */
    }
    expect(
      cleanup !== undefined && existsSync(f.file),
      "D2-04 interrupted release leaves only an empty reclaimable directory",
    ).toBe(true);
    cleanup?.();
  }, 30_000);

  it("D2-05", () => {
    const f = fixture();
    const value = randomUUID();
    const cleanup = writeStudioTokenFile(f.file, value);
    writeFileSync(`${f.file}.lock`, "", { flag: "wx", mode: 0o600 });
    expect(
      refused(f.file, "ELEGACYEXPORTLOCK"),
      "D2-05 unidentified legacy lock is never assumed dead",
    ).toBe(true);
    cleanup();
    expect(
      readFileSync(f.file, "utf8").trim() === value && existsSync(`${f.file}.lock`),
      "D2-05 uncertain lock preserves shutdown and foreign state",
    ).toBe(true);
  }, 30_000);

  it.skipIf(process.platform !== "linux" && process.platform !== "darwin")(
    "D2-06",
    async () => {
      const f = fixture();
      const first = holder(f);
      expect(
        (await first.wait(outcomes)) === "held",
        "D2-06 original holder reached critical section",
      ).toBe(true);
      await stop(first.child);
      let ownerFile: string | undefined;
      let owner: Record<string, unknown> | undefined;
      try {
        ownerFile = path.join(`${f.file}.lock`, readdirSync(`${f.file}.lock`)[0]!);
        owner = JSON.parse(readFileSync(ownerFile, "utf8")) as Record<string, unknown>;
      } catch {
        /* r1 has no recoverable owner record. */
      }
      expect(
        owner !== undefined && ownerFile !== undefined,
        "D2-06 owner metadata was published atomically",
      ).toBe(true);
      if (owner === undefined || ownerFile === undefined) return;
      owner.pid = process.pid; // Simulate PID reuse after reboot; no live holder owns this record.
      owner.bootId =
        process.platform === "linux"
          ? "linux:00000000-0000-0000-0000-000000000000"
          : "darwin-bootsessionuuid:00000000-0000-0000-0000-000000000000";
      writeFileSync(ownerFile, JSON.stringify(owner), { mode: 0o600 });
      let cleanup: (() => void) | undefined;
      await r4gNativeRecovery(f.file);
      try {
        cleanup = writeStudioTokenFile(f.file, randomUUID());
      } catch {
        /* Fixed boolean below. */
      }
      expect(
        cleanup !== undefined && existsSync(f.file),
        "D2-06 different boot requires explicit generation recovery before normal publication",
      ).toBe(true);
      cleanup?.();
    },
    30_000,
  );
});

// The subprocess rows run on the venue's actual identity sources. Platform alone does not
// imply a qualified machine or stable boot: keep the automatic positives when both exist,
// and exercise the refusal/confirmed-command path rather than skipping an unqualified host.
function r4gNativeOwner(file: string): Record<string, unknown> {
  const lock = `${file}.lock`;
  return JSON.parse(readFileSync(path.join(lock, readdirSync(lock)[0]!), "utf8")) as Record<
    string,
    unknown
  >;
}
function r4gQualifiedOwner(owner: Record<string, unknown>): boolean {
  const domain = owner.domain as Record<string, unknown> | undefined;
  const machine = typeof domain?.machineId === "string" ? domain.machineId : "";
  return (
    /[1-9a-f]/.test(machine) &&
    ((domain?.platform === "linux" &&
      domain.machineIdSource === "linux-machine-id" &&
      /^[a-f0-9]{32}$/.test(machine)) ||
      (domain?.platform === "darwin" &&
        domain.machineIdSource === "darwin-platform-uuid" &&
        /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(machine)))
  );
}
function r4gNeedsConfirmation(file: string): boolean {
  if (process.platform !== "linux" && process.platform !== "darwin") return false;
  const owner = r4gNativeOwner(file);
  const boot = typeof owner.bootId === "string" ? owner.bootId : "";
  return (
    !r4gQualifiedOwner(owner) ||
    !/^(?:linux|darwin-bootsessionuuid):[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(boot)
  );
}
async function r4gNativeRecovery(file: string): Promise<void> {
  const owner = r4gNativeOwner(file);
  const domain = owner.domain as Record<string, unknown> | undefined;
  const hostname =
    domain?.hostname ?? (domain?.machineIdSource === "hostname" ? domain.machineId : undefined);
  const host =
    typeof hostname === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/.test(hostname)
      ? hostname
      : "unknown";
  const identity = owner.startIdentity;
  const start =
    typeof identity === "string" &&
    (/^linux-start-ticks:\d{1,20}$/.test(identity) ||
      /^darwin-start:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) {1,2}\d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/.test(
        identity,
      ))
      ? identity
      : "unknown";
  const probe = vi.spyOn(process, "kill").mockImplementation(() => {
    throw new Error("D2 unexpected local process probe");
  });
  try {
    await confirmExportLockRecovery(
      file,
      `host=${host}; pid=${String(owner.pid)}; start=${start}; machine=${r4gQualifiedOwner(owner) ? "qualified" : "unqualified"}`,
    );
    expect(probe.mock.calls.length === 0, "D2 explicit recovery never probes a local PID").toBe(
      true,
    );
  } finally {
    probe.mockRestore();
  }
}
async function r4gUnqualifiedContenders(f: ReturnType<typeof fixture>): Promise<void> {
  const generation = r4gNativeOwner(f.file).nonce;
  const blocked = [holder(f), holder(f)];
  const refusals = await Promise.all(blocked.map((item) => item.wait(outcomes)));
  expect(
    refusals.every((state) => state === "refused") && r4gNativeOwner(f.file).nonce === generation,
    "D2-03 both contenders refuse an unqualified generation without reaching a local PID barrier",
  ).toBe(true);
  await r4gNativeRecovery(f.file);
  const contenders = [holder(f), holder(f)];
  const results = await Promise.all(contenders.map((item) => item.wait(outcomes)));
  expect(
    results.filter((state) => state === "held").length === 1 &&
      results.filter((state) => state === "refused").length === 1,
    "D2-03 confirmed recovery still admits exactly one concurrent live holder",
  ).toBe(true);
  expect(refused(f.file), "D2-03 losing contender cannot remove the winning live generation").toBe(
    true,
  );
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { vi } from "vitest";
import { confirmExportLockRecovery } from "./export-confirmation-fixture.js";
