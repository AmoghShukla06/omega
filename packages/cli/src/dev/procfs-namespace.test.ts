import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { studioDevCommand } from "./dev-command.js";
import { acquireStudioExportLock } from "./studio-export-lock.js";
import { writeStudioTokenFile } from "./token-file.js";

// Inject both procfs coordinates and process visibility; never enter a real namespace or signal a PID.
const proc = vi.hoisted(() => ({
  machine: "",
  boot: "",
  namespace: "",
  self: "",
  ticks: "",
  selfFailure: "",
  statFailure: "",
  statReads: 0,
  holderAlive: true,
}));
const calls = vi.hoisted(() => ({
  start: vi.fn(() => {
    throw new Error("ST4 unexpected startup");
  }),
  embed: vi.fn(() => {
    throw new Error("ST4 unexpected environment parsing");
  }),
}));
vi.mock("./dev-start.js", () => ({ startStudioDev: calls.start, loadStudioWorkflow: calls.start }));
vi.mock("./dev-embed.js", () => ({ resolveStudioEmbedTrust: calls.embed }));
vi.mock("./dev-terminal.js", () => ({ runStudioDevInTerminal: calls.start }));
vi.mock("./dev-print.js", () => ({ printStudioDevStart: calls.start }));
vi.mock("node:os", async (original) => {
  const actual = await original<typeof import("node:os")>();
  return { ...actual, hostname: () => "simulated-holder" };
});
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return {
    ...actual,
    readlinkSync: (
      file: Parameters<typeof actual.readlinkSync>[0],
      options: Parameters<typeof actual.readlinkSync>[1],
    ) => {
      if (file === "/proc/self") {
        if (proc.selfFailure !== "")
          throw Object.assign(new Error("ST4 injected procfs failure"), { code: proc.selfFailure });
        return proc.self;
      }
      if (file === "/proc/self/ns/pid") return proc.namespace;
      if (typeof file === "string" && file.startsWith("/proc/"))
        throw new Error("ST4 unexpected procfs link");
      return actual.readlinkSync(file, options);
    },
    readFileSync: (
      file: Parameters<typeof actual.readFileSync>[0],
      options: Parameters<typeof actual.readFileSync>[1],
    ) => {
      if (file === "/etc/machine-id") return `${proc.machine}\n`;
      if (file === "/proc/sys/kernel/random/boot_id") return `${proc.boot}\n`;
      if (typeof file === "string" && /^\/proc\/\d+\/stat$/.test(file)) {
        proc.statReads++;
        if (proc.statFailure !== "")
          throw Object.assign(new Error("ST4 injected procfs failure"), { code: proc.statFailure });
        return `1 (fixture) ${[...Array<string>(19).fill("0"), proc.ticks].join(" ")}`;
      }
      if (typeof file === "string" && file.startsWith("/proc/"))
        throw new Error("ST4 unexpected procfs file");
      return actual.readFileSync(file, options);
    },
  };
});

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const roots: string[] = [];
let output: string[] = [];
beforeEach(() => {
  Object.defineProperty(process, "platform", { ...platform, value: "linux" });
  proc.machine = randomUUID().replace(/-/g, "");
  proc.boot = randomUUID();
  proc.namespace = "pid:[101]";
  proc.self = String(process.pid);
  proc.ticks = "101";
  proc.selfFailure = "";
  proc.statFailure = "";
  proc.statReads = 0;
  proc.holderAlive = true;
  output = [];
  calls.start.mockClear();
  calls.embed.mockClear();
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    output.push(String(chunk));
    return true;
  });
  vi.spyOn(process, "kill").mockImplementation(() => {
    if (!proc.holderAlive)
      throw Object.assign(new Error("ST4 simulated absent PID"), { code: "ESRCH" });
    return true;
  });
});
afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function record(lock: string) {
  const entry = path.join(lock, readdirSync(lock)[0]!);
  const raw = readFileSync(entry, "utf8");
  return { entry, raw, value: JSON.parse(raw) as Record<string, unknown> };
}
function hold(configureHolder: () => void = () => {}) {
  const root = mkdtempSync(path.join(tmpdir(), "ref2203-procfs-"));
  roots.push(root);
  const file = path.join(root, "export");
  const lock = `${file}.lock`;
  const original = randomUUID();
  const cleanup = writeStudioTokenFile(file, original);
  configureHolder();
  const readsBeforeHold = proc.statReads;
  const release = acquireStudioExportLock(lock);
  return { root, file, lock, original, cleanup, release, readsBeforeHold };
}
function expectedRefusal(f: ReturnType<typeof hold>, held: ReturnType<typeof record>): string {
  const start =
    typeof held.value.startIdentity === "string" &&
    /^linux-start-ticks:\d+$/.test(held.value.startIdentity)
      ? held.value.startIdentity
      : "unknown";
  const quoted = `'${path.resolve(f.file).replace(/'/g, "'\\''")}'`;
  return (
    `Studio token export sidecar ${JSON.stringify(f.lock)} is locked by a live or unverified owner. ` +
    `Holder: host=simulated-holder; pid=${process.pid}; start=${start}; machine=qualified; generation=${String(held.value.nonce)}. ` +
    "Automatic reclamation requires qualified machine identity and the same stable boot. Linux also requires the same PID namespace and an absent PID (ESRCH); live-looking or reused PIDs require explicit recovery. Darwin permits an absent PID or mismatched process start identity. " +
    "No lease, heartbeat or filesystem-locality inference is used. Retry after a verifiable publisher exits, or use another --token-file path. " +
    "For explicit recovery, confirm no omega dev publisher is running on any machine or PID namespace sharing this store, " +
    `then remove only this generation by running:\nomega dev --reclaim-export-lock ${String(held.value.nonce)} --token-file ${quoted}\n` +
    "This command only removes the confirmed sidecar generation and exits; rerun omega dev to publish."
  );
}
function refusePublicationAndCleanup(f: ReturnType<typeof hold>, expectedProbes = 2): void {
  const held = record(f.lock);
  const next = randomUUID();
  const probes = vi.mocked(process.kill).mock.calls.length;
  let message: string | undefined;
  try {
    writeStudioTokenFile(f.file, next);
  } catch (error) {
    if (error instanceof Error && (error as NodeJS.ErrnoException).code === "EEXIST")
      message = error.message;
  }
  expect(
    message === expectedRefusal(f, held) &&
      !message.includes(f.original) &&
      !message.includes(next) &&
      !message.includes(held.raw),
    "ST4 procfs refusal is exact, generation-bearing and value-free with the explicit recovery command",
  ).toBe(true);
  expect(
    record(f.lock).raw === held.raw && readFileSync(f.file, "utf8") === `${f.original}\n`,
    "ST4 refused publication leaves the holder generation and export bytes unchanged",
  ).toBe(true);
  let safe = true;
  try {
    f.cleanup();
  } catch {
    safe = false;
  }
  expect(
    safe && record(f.lock).raw === held.raw && readFileSync(f.file, "utf8") === `${f.original}\n`,
    "ST4 refused cleanup cannot delete the export or reclaim the live holder generation",
  ).toBe(true);
  expect(
    vi.mocked(process.kill).mock.calls.length === probes + expectedProbes,
    "ST4 procfs controls reach exactly the intended process-evidence branch",
  ).toBe(true);
}
async function confirmAndPublish(f: ReturnType<typeof hold>): Promise<void> {
  const generation = String(record(f.lock).value.nonce);
  const probes = vi.mocked(process.kill).mock.calls.length;
  // End the simulated holder without releasing its record before operator-confirmed maintenance.
  // The command is confirmation, not a way to authorize reclaiming an actually live publisher.
  proc.holderAlive = false;
  let recovered = false;
  try {
    await studioDevCommand(["--reclaim-export-lock", generation, "--token-file", f.file]);
    recovered = true;
  } catch {
    /* Report only fixed-message booleans, not caught diagnostics or fixture values. */
  }
  expect(
    recovered &&
      !existsSync(f.lock) &&
      readFileSync(f.file, "utf8") === `${f.original}\n` &&
      vi.mocked(process.kill).mock.calls.length === probes &&
      calls.start.mock.calls.length === 0 &&
      calls.embed.mock.calls.length === 0 &&
      output.join("") ===
        "Confirmed Studio export lock generation removed. No export was changed and Studio was not started; rerun omega dev to publish.\n",
    "ST4 explicit recovery removes only the confirmed generation without PID probes, startup or export changes",
  ).toBe(true);
  proc.holderAlive = true;
  const next = randomUUID();
  const cleanup = writeStudioTokenFile(f.file, next);
  const release = acquireStudioExportLock(f.lock);
  const held = record(f.lock);
  f.release();
  f.cleanup();
  expect(
    record(f.lock).raw === held.raw && readFileSync(f.file, "utf8") === `${next}\n`,
    "ST4 normal publication works after confirmation and stale release cannot remove its replacement",
  ).toBe(true);
  release();
  cleanup();
  expect(
    readdirSync(f.root).length === 0,
    "ST4 confirmed recovery leaves no sidecar, staging file or export after cleanup",
  ).toBe(true);
}
function recoverAutomatically(f: ReturnType<typeof hold>): void {
  const held = record(f.lock);
  const probes = vi.mocked(process.kill).mock.calls.length;
  let release: (() => void) | undefined;
  try {
    release = acquireStudioExportLock(f.lock);
  } catch {
    /* Fixed boolean below. */
  }
  expect(
    release !== undefined &&
      record(f.lock).value.nonce !== held.value.nonce &&
      vi.mocked(process.kill).mock.calls.length === probes + 1 &&
      readFileSync(f.file, "utf8") === `${f.original}\n` &&
      output.length === 0,
    "ST4 qualified same-boot same-namespace positive death proof still recovers without explicit confirmation",
  ).toBe(true);
  if (release === undefined) return;
  const next = record(f.lock);
  proc.holderAlive = true;
  f.release();
  f.cleanup();
  expect(
    record(f.lock).raw === next.raw && readFileSync(f.file, "utf8") === `${f.original}\n`,
    "ST4 stale release and cleanup preserve the automatically recovered live generation and export",
  ).toBe(true);
  release();
  const value = randomUUID();
  const cleanup = writeStudioTokenFile(f.file, value);
  expect(
    readFileSync(f.file, "utf8") === `${value}\n`,
    "ST4 normal publication follows automatic recovery",
  ).toBe(true);
  cleanup();
  expect(
    readdirSync(f.root).length === 0,
    "ST4 automatic recovery cleans up only its own state",
  ).toBe(true);
}
function rewriteBinding(f: ReturnType<typeof hold>, binding: unknown, remove = false): void {
  const held = record(f.lock);
  if (remove) delete held.value.linuxProcfsPidBound;
  else held.value.linuxProcfsPidBound = binding;
  writeFileSync(held.entry, JSON.stringify(held.value));
}

describe("studio export lock: Linux procfs PID evidence", () => {
  it("ST4-D121", async () => {
    const f = hold(() => {
      proc.self = String(process.pid + 1);
    });
    const held = record(f.lock);
    expect(
      held.value.linuxProcfsPidBound === false &&
        String(held.value.startIdentity).startsWith("instance:") &&
        proc.statReads === f.readsBeforeHold &&
        (held.value.domain as Record<string, unknown>).pidNamespace === proc.namespace,
      "ST4 unequal numeric self hints retain unavailable diagnostic ticks despite equal namespace inodes",
    ).toBe(true);
    // Only the unrelated numeric procfs PID changes; kill still reports the actual holder alive.
    proc.ticks = "202";
    const reads = proc.statReads;
    refusePublicationAndCleanup(f);
    expect(
      proc.holderAlive && proc.statReads === reads,
      "ST4 mismatched procfs ticks are never read as holder death evidence",
    ).toBe(true);
    await confirmAndPublish(f);
  });
  it("ST4-D122", async () => {
    const f = hold();
    const held = record(f.lock);
    expect(
      held.value.linuxProcfsPidBound === true &&
        held.value.startIdentity === "linux-start-ticks:101",
      "ST4 matching numeric self persists legacy diagnostic metadata, not namespace authority",
    ).toBe(true);
    proc.self = String(process.pid + 1);
    proc.ticks = "202";
    const reads = proc.statReads;
    refusePublicationAndCleanup(f);
    expect(
      proc.statReads === reads,
      "ST4 a mismatched contender never reads numeric procfs start evidence",
    ).toBe(true);
    await confirmAndPublish(f);
  });
  it("ST4-D123", async () => {
    const f = hold();
    rewriteBinding(f, undefined, true);
    proc.ticks = "202";
    expect(
      !Object.hasOwn(record(f.lock).value, "linuxProcfsPidBound"),
      "ST4 legacy fixture genuinely lacks the binding marker",
    ).toBe(true);
    refusePublicationAndCleanup(f);
    await confirmAndPublish(f);
  });
  it("ST4-D124", async () => {
    const f = hold();
    proc.ticks = "202";
    expect(
      record(f.lock).value.linuxProcfsPidBound === true && proc.self === String(process.pid),
      "ST4 PID-reuse refusal retains the legacy marker and matching numeric self hint",
    ).toBe(true);
    refusePublicationAndCleanup(f);
    await confirmAndPublish(f);
  });
  it("ST4-D125", () => {
    const f = hold(() => {
      proc.self = String(process.pid + 1);
    });
    proc.holderAlive = false;
    expect(
      record(f.lock).value.linuxProcfsPidBound === false,
      "ST4 absent-PID fixture has explicitly unbound procfs coordinates",
    ).toBe(true);
    recoverAutomatically(f);
  });
  it("ST4-D126", () => {
    const f = hold();
    rewriteBinding(f, undefined, true);
    proc.self = String(process.pid + 1);
    proc.holderAlive = false;
    // Legacy means missing ONLY the diagnostic marker, not missing qualified machine/boot/namespace.
    expect(
      !Object.hasOwn(record(f.lock).value, "linuxProcfsPidBound"),
      "ST4 legacy ESRCH control lacks only the start-binding marker",
    ).toBe(true);
    recoverAutomatically(f);
  });
  it("ST4-D127", async () => {
    const f = hold(() => {
      proc.selfFailure = "EACCES";
    });
    expect(
      record(f.lock).value.linuxProcfsPidBound === false &&
        String(record(f.lock).value.startIdentity).startsWith("instance:") &&
        proc.statReads === f.readsBeforeHold,
      "ST4 unreadable holder coordinates record only unavailable start evidence",
    ).toBe(true);
    proc.selfFailure = "";
    proc.ticks = "202";
    refusePublicationAndCleanup(f);
    await confirmAndPublish(f);
  });
  it("ST4-D128", async () => {
    const f = hold();
    proc.selfFailure = "EACCES";
    proc.ticks = "202";
    refusePublicationAndCleanup(f);
    await confirmAndPublish(f);
  });
  it("ST4-D129", async () => {
    const f = hold();
    proc.ticks = "202";
    const reads = proc.statReads;
    // Acquisition records matching coordinates, then the procfs view changes before target lookup.
    vi.mocked(process.kill).mockImplementation(() => {
      proc.self = String(process.pid + 1);
      return true;
    });
    refusePublicationAndCleanup(f);
    expect(
      proc.statReads === reads + 1,
      "ST4 only acquisition-time diagnostic ticks are read; Linux never reads target ticks after kill",
    ).toBe(true);
    await confirmAndPublish(f);
  });
  it("ST4-D130", async () => {
    const f = hold();
    rewriteBinding(f, "true");
    proc.ticks = "202";
    refusePublicationAndCleanup(f);
    await confirmAndPublish(f);
  });
  it("ST4-D131", async () => {
    const f = hold();
    rewriteBinding(f, false);
    proc.ticks = "202";
    expect(
      record(f.lock).value.startIdentity === "linux-start-ticks:101",
      "ST4 false-marker control retains comparable recorded ticks",
    ).toBe(true);
    refusePublicationAndCleanup(f);
    await confirmAndPublish(f);
  });
  it("ST4-D132", async () => {
    const f = hold();
    proc.ticks = "202";
    proc.statFailure = "ESRCH";
    refusePublicationAndCleanup(f);
    await confirmAndPublish(f);
  });
  it("ST4-D133", async () => {
    const f = hold();
    proc.namespace = "pid:[202]";
    proc.ticks = "202";
    proc.holderAlive = false;
    refusePublicationAndCleanup(f, 0);
    await confirmAndPublish(f);
  });
  it("ST4-D134", async () => {
    const f = hold();
    refusePublicationAndCleanup(f);
    await confirmAndPublish(f);
  });
  it("ST4-D135", async () => {
    const f = hold(() => {
      proc.self = ` ${process.pid}`;
    });
    expect(
      record(f.lock).value.linuxProcfsPidBound === false && proc.statReads === f.readsBeforeHold,
      "ST4 numerically similar self text does not set the legacy diagnostic hint",
    ).toBe(true);
    proc.self = String(process.pid);
    proc.ticks = "202";
    refusePublicationAndCleanup(f);
    await confirmAndPublish(f);
  });
  it("ST4-D136", async () => {
    const f = hold();
    proc.selfFailure = "ESRCH";
    proc.ticks = "202";
    refusePublicationAndCleanup(f);
    await confirmAndPublish(f);
  });
});
