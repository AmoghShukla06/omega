import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { studioDevCommand, studioDevHelp } from "./dev-command.js";
import { acquireStudioExportLock } from "./studio-export-lock.js";
import { writeStudioTokenFile } from "./token-file.js";

// Deterministic injected readers, never real namespaces, processes, clock waits or machine identities.
const sim = vi.hoisted(() => ({
  machine: "",
  boot: "",
  namespace: "",
  ticks: "",
  start: "",
  signal: "live",
  probed: false,
  selfReads: 0,
  postProbeSelfReads: 0,
  postProbeStatReads: 0,
  psReads: 0,
  schedule: "",
  scheduleFired: false,
}));
const calls = vi.hoisted(() => ({
  start: vi.fn(() => {
    throw new Error("ST4 unexpected startup");
  }),
}));
vi.mock("./dev-start.js", () => ({ startStudioDev: calls.start, loadStudioWorkflow: calls.start }));
vi.mock("./dev-embed.js", () => ({ resolveStudioEmbedTrust: calls.start }));
vi.mock("./dev-terminal.js", () => ({ runStudioDevInTerminal: calls.start }));
vi.mock("./dev-print.js", () => ({ printStudioDevStart: calls.start }));
vi.mock("node:os", async (original) => {
  const actual = await original<typeof import("node:os")>();
  return { ...actual, hostname: () => "simulated-holder" };
});
vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();
  return {
    ...actual,
    execFileSync: (file: string, args: string[]) => {
      if (file === "/usr/sbin/ioreg") return `"IOPlatformUUID" = "${sim.machine}"`;
      if (file === "/usr/sbin/sysctl" && args.join(" ") === "-n kern.bootsessionuuid") {
        sim.probed = false;
        return sim.boot;
      }
      if (file === "/bin/ps") {
        sim.psReads++;
        return sim.start;
      }
      throw new Error("ST4 unexpected identity command");
    },
  };
});
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return {
    ...actual,
    readlinkSync: (
      file: Parameters<typeof actual.readlinkSync>[0],
      options: Parameters<typeof actual.readlinkSync>[1],
    ) => {
      if (file === "/proc/self/ns/pid") return sim.namespace;
      if (file === "/proc/self") {
        sim.selfReads++;
        if (sim.probed) sim.postProbeSelfReads++;
        // Switch the procfs view AFTER choosing a matching self spelling but BEFORE target stat.
        const self = String(process.pid);
        if (
          (sim.schedule === "holder-split" && sim.selfReads === 2) ||
          (sim.schedule === "contender-split" && sim.probed)
        ) {
          sim.ticks = "202";
          sim.scheduleFired = true;
        }
        return self;
      }
      if (typeof file === "string" && file.startsWith("/proc/"))
        throw new Error("ST4 unexpected procfs link");
      return actual.readlinkSync(file, options);
    },
    readFileSync: (
      file: Parameters<typeof actual.readFileSync>[0],
      options: Parameters<typeof actual.readFileSync>[1],
    ) => {
      if (file === "/etc/machine-id") return `${sim.machine}\n`;
      if (file === "/proc/sys/kernel/random/boot_id") {
        sim.probed = false;
        return `${sim.boot}\n`;
      }
      if (typeof file === "string" && /^\/proc\/\d+\/stat$/.test(file)) {
        if (sim.probed) sim.postProbeStatReads++;
        return `1 (fixture) ${[...Array<string>(19).fill("0"), sim.ticks].join(" ")}`;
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
  sim.machine = randomUUID().replace(/-/g, "");
  sim.boot = randomUUID();
  sim.namespace = "pid:[101]";
  sim.ticks = "101";
  sim.start = "Mon Nov 2 10:00:00 2026";
  sim.signal = "live";
  sim.probed = false;
  sim.selfReads = 0;
  sim.postProbeSelfReads = 0;
  sim.postProbeStatReads = 0;
  sim.psReads = 0;
  sim.schedule = "";
  sim.scheduleFired = false;
  output = [];
  calls.start.mockClear();
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    output.push(String(chunk));
    return true;
  });
  vi.spyOn(process, "kill").mockImplementation(() => {
    sim.probed = true;
    if (sim.signal !== "live")
      throw Object.assign(new Error("ST4 injected signal result"), { code: sim.signal });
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
function hold(configure: () => void = () => {}) {
  const root = mkdtempSync(path.join(tmpdir(), "ref2203-own-"));
  roots.push(root);
  const file = path.join(root, "export");
  const lock = `${file}.lock`;
  const original = randomUUID();
  const cleanup = writeStudioTokenFile(file, original);
  configure();
  const release = acquireStudioExportLock(lock);
  const generation = String(record(lock).value.nonce);
  return { root, file, lock, original, cleanup, release, generation };
}
function expected(f: ReturnType<typeof hold>, holder: string): string {
  const quoted = `'${path.resolve(f.file).replace(/'/g, "'\\''")}'`;
  return (
    `Studio token export sidecar ${JSON.stringify(f.lock)} is locked by a live or unverified owner. ` +
    `Holder: ${holder}; generation=${f.generation}. ` +
    "Automatic reclamation requires qualified machine identity and the same stable boot. Linux also requires the same PID namespace and an absent PID (ESRCH); live-looking or reused PIDs require explicit recovery. Darwin permits an absent PID or mismatched process start identity. " +
    "No lease, heartbeat or filesystem-locality inference is used. Retry after a verifiable publisher exits, or use another --token-file path. " +
    "For explicit recovery, confirm no omega dev publisher is running on any machine or PID namespace sharing this store, " +
    `then remove only this generation by running:\nomega dev --reclaim-export-lock ${f.generation} --token-file ${quoted}\n` +
    "This command only removes the confirmed sidecar generation and exits; rerun omega dev to publish."
  );
}
function linuxHolder(host = "simulated-holder", machine = "qualified", ticks = "101"): string {
  return `host=${host}; pid=${process.pid}; start=linux-start-ticks:${ticks}; machine=${machine}`;
}
// No expect calls while Object.prototype is modified: restore first, then render fixed booleans only.
function observeRefusal(f: ReturnType<typeof hold>) {
  const raw = record(f.lock).raw;
  const next = randomUUID();
  const probes = vi.mocked(process.kill).mock.calls.length;
  let message: string | undefined;
  try {
    writeStudioTokenFile(f.file, next);
  } catch (error) {
    if (error instanceof Error && (error as NodeJS.ErrnoException).code === "EEXIST")
      message = error.message;
  }
  const publicationPreserved =
    existsSync(f.lock) &&
    record(f.lock).raw === raw &&
    readFileSync(f.file, "utf8") === `${f.original}\n`;
  let safe = true;
  try {
    f.cleanup();
  } catch {
    safe = false;
  }
  return {
    message,
    next,
    raw,
    publicationPreserved,
    cleanupPreserved:
      safe &&
      existsSync(f.lock) &&
      record(f.lock).raw === raw &&
      readFileSync(f.file, "utf8") === `${f.original}\n`,
    probes: vi.mocked(process.kill).mock.calls.length - probes,
  };
}
function assertRefusal(
  f: ReturnType<typeof hold>,
  result: ReturnType<typeof observeRefusal>,
  probes = 2,
  holder = linuxHolder(),
): void {
  expect(
    result.message === expected(f, holder) &&
      !result.message.includes(f.original) &&
      !result.message.includes(result.next) &&
      !result.message.includes(result.raw),
    "ST4 refusal gives exact value-free holder metadata, generation and explicit recovery command",
  ).toBe(true);
  expect(
    result.publicationPreserved && result.cleanupPreserved,
    "ST4 publication and cleanup preserve both the held generation and existing export",
  ).toBe(true);
  expect(
    result.probes === probes && sim.postProbeStatReads === 0 && sim.postProbeSelfReads === 0,
    "ST4 Linux uses only the intended signal probes, never target ticks or numeric-self authority",
  ).toBe(true);
}
async function confirm(f: ReturnType<typeof hold>): Promise<void> {
  // Simulate the operator stopping the holder before confirmation; the command itself must not probe.
  sim.signal = "ESRCH";
  const probes = vi.mocked(process.kill).mock.calls.length;
  let done = false;
  try {
    await studioDevCommand(["--reclaim-export-lock", f.generation, "--token-file", f.file]);
    done = true;
  } catch {
    /* Fixed booleans only. */
  }
  expect(
    done &&
      !existsSync(f.lock) &&
      readFileSync(f.file, "utf8") === `${f.original}\n` &&
      vi.mocked(process.kill).mock.calls.length === probes &&
      calls.start.mock.calls.length === 0 &&
      output.join("") ===
        "Confirmed Studio export lock generation removed. No export was changed and Studio was not started; rerun omega dev to publish.\n",
    "ST4 confirmed recovery changes only the requested generation without probes or startup",
  ).toBe(true);
  sim.signal = "live";
  sim.schedule = "";
  const next = randomUUID();
  const cleanup = writeStudioTokenFile(f.file, next);
  const release = acquireStudioExportLock(f.lock);
  const held = record(f.lock).raw;
  f.release();
  f.cleanup();
  expect(
    record(f.lock).raw === held && readFileSync(f.file, "utf8") === `${next}\n`,
    "ST4 stale release and cleanup cannot remove the replacement after explicit recovery",
  ).toBe(true);
  release();
  cleanup();
  expect(
    readdirSync(f.root).length === 0,
    "ST4 confirmed recovery leaves no owned state after cleanup",
  ).toBe(true);
}
function acquireReplacement(f: ReturnType<typeof hold>) {
  const probes = vi.mocked(process.kill).mock.calls.length;
  let release: (() => void) | undefined;
  try {
    release = acquireStudioExportLock(f.lock);
  } catch {
    /* Fixed booleans after restoration. */
  }
  return { release, probes: vi.mocked(process.kill).mock.calls.length - probes };
}
function assertAutomatic(
  f: ReturnType<typeof hold>,
  result: ReturnType<typeof acquireReplacement>,
): void {
  expect(
    result.release !== undefined &&
      result.probes === 1 &&
      record(f.lock).value.nonce !== f.generation &&
      readFileSync(f.file, "utf8") === `${f.original}\n` &&
      output.length === 0,
    "ST4 positive qualified death proof automatically replaces only the dead generation",
  ).toBe(true);
  if (result.release === undefined) return;
  const raw = record(f.lock).raw;
  sim.signal = "live";
  f.release();
  f.cleanup();
  expect(
    record(f.lock).raw === raw && readFileSync(f.file, "utf8") === `${f.original}\n`,
    "ST4 stale ownership cannot remove an automatically recovered live generation",
  ).toBe(true);
  result.release();
  const cleanup = writeStudioTokenFile(f.file, randomUUID());
  cleanup();
  expect(
    readdirSync(f.root).length === 0,
    "ST4 automatic recovery supports normal publication and cleanup",
  ).toBe(true);
}
function darwin(): void {
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  sim.machine = randomUUID();
}
const nestedFields = new Set([
  "platform",
  "machineId",
  "machineIdSource",
  "pidNamespace",
  "hostname",
]);
function changeField(f: ReturnType<typeof hold>, field: string, remove: boolean): unknown {
  const held = record(f.lock);
  const target = nestedFields.has(field)
    ? (held.value.domain as Record<string, unknown>)
    : held.value;
  const value = target[field];
  if (remove) delete target[field];
  else target[field] = [];
  writeFileSync(held.entry, JSON.stringify(held.value));
  return value;
}
function withInherited<T>(
  field: string,
  value: unknown,
  accessor: boolean,
  operation: () => T,
): { result: T; reads: number } {
  const previous = Object.getOwnPropertyDescriptor(Object.prototype, field);
  let reads = 0;
  Object.defineProperty(
    Object.prototype,
    field,
    accessor
      ? {
          configurable: true,
          get: () => {
            reads++;
            return value;
          },
        }
      : { configurable: true, writable: true, value },
  );
  try {
    return { result: operation(), reads };
  } finally {
    if (previous === undefined) Reflect.deleteProperty(Object.prototype, field);
    else Object.defineProperty(Object.prototype, field, previous);
  }
}
function missingHolder(field: string): string {
  if (field === "hostname") return linuxHolder("unknown");
  if (field === "linuxProcfsPidBound") return linuxHolder();
  if (nestedFields.has(field) || field === "domain") return linuxHolder("unknown", "unqualified");
  return "host=unknown; pid=unknown; start=unknown; machine=unqualified";
}
function authorityField(field: string): boolean {
  return field !== "hostname" && field !== "linuxProcfsPidBound";
}

describe("studio export lock: owner record authority", () => {
  it("ST4-D137", async () => {
    const f = hold();
    sim.ticks = "202";
    assertRefusal(f, observeRefusal(f));
    await confirm(f);
  });
  it("ST4-D138", () => {
    const f = hold();
    sim.signal = "ESRCH";
    assertAutomatic(f, acquireReplacement(f));
    expect(
      sim.postProbeStatReads === 0,
      "ST4 same-namespace ESRCH is independent of numeric procfs start ticks",
    ).toBe(true);
  });
  it("ST4-D139", async () => {
    const f = hold();
    sim.namespace = "pid:[202]";
    sim.signal = "ESRCH";
    assertRefusal(f, observeRefusal(f), 0);
    await confirm(f);
  });
  it("ST4-D140", async () => {
    const f = hold();
    sim.signal = "EPERM";
    sim.ticks = "202";
    assertRefusal(f, observeRefusal(f));
    await confirm(f);
  });
  it("ST4-D141", () => {
    darwin();
    const f = hold();
    sim.start = "Mon Nov 2 11:00:00 2026";
    const reads = sim.psReads;
    const result = acquireReplacement(f);
    expect(
      sim.psReads === reads + 2,
      "ST4 Darwin still reads acquisition and target start identities for positive PID-reuse proof",
    ).toBe(true);
    assertAutomatic(f, result);
  });
  it("ST4-D142", () => {
    darwin();
    const f = hold();
    sim.signal = "ESRCH";
    assertAutomatic(f, acquireReplacement(f));
  });
  // Every consumed field: valid inherited data and inherited accessors are equally non-authoritative.
  for (const [id, field, accessor] of [
    ["ST4-D143", "machineId", false],
    ["ST4-D144", "machineId", true],
    ["ST4-D145", "machineIdSource", false],
    ["ST4-D146", "machineIdSource", true],
    ["ST4-D147", "bootId", false],
    ["ST4-D148", "bootId", true],
    ["ST4-D149", "pidNamespace", false],
    ["ST4-D150", "pidNamespace", true],
    ["ST4-D151", "linuxProcfsPidBound", false],
    ["ST4-D152", "linuxProcfsPidBound", true],
    ["ST4-D153", "pid", false],
    ["ST4-D154", "pid", true],
    ["ST4-D155", "startIdentity", false],
    ["ST4-D156", "startIdentity", true],
    ["ST4-D157", "nonce", false],
    ["ST4-D158", "nonce", true],
    ["ST4-D159", "hostname", false],
    ["ST4-D160", "hostname", true],
    ["ST4-D161", "platform", false],
    ["ST4-D162", "platform", true],
    ["ST4-D163", "domain", false],
    ["ST4-D164", "domain", true],
    ["ST4-D165", "version", false],
    ["ST4-D166", "version", true],
    ["ST4-D167", "createdAt", false],
    ["ST4-D168", "createdAt", true],
  ] as const)
    it(id, async () => {
      const f = hold();
      const inherited = changeField(f, field, true);
      const own = record(f.lock).value;
      const target = nestedFields.has(field) ? (own.domain as Record<string, unknown>) : own;
      expect(
        !Object.hasOwn(target, field),
        "ST4 inherited-field fixture genuinely omits the own data field",
      ).toBe(true);
      sim.ticks = "202";
      sim.signal = authorityField(field) ? "ESRCH" : "live";
      const observed = withInherited(field, inherited, accessor, () => observeRefusal(f));
      expect(
        observed.reads === 0,
        "ST4 inherited owner accessors are never read by parsing or diagnostics",
      ).toBe(true);
      assertRefusal(f, observed.result, authorityField(field) ? 0 : 2, missingHolder(field));
      await confirm(f);
    });
  it("ST4-D169", () => {
    const f = hold();
    sim.signal = "ESRCH";
    const observed = withInherited("machineId", randomUUID(), true, () => acquireReplacement(f));
    expect(
      observed.reads === 0,
      "ST4 valid own fields shadow ambient inherited accessors without reading them",
    ).toBe(true);
    assertAutomatic(f, observed.result);
  });
  it("ST4-D170", async () => {
    darwin();
    const f = hold();
    changeField(f, "pidNamespace", true);
    sim.signal = "ESRCH";
    const observed = withInherited("pidNamespace", null, true, () => observeRefusal(f));
    expect(
      observed.reads === 0,
      "ST4 inherited null cannot substitute for Darwin's explicit own not-applicable namespace",
    ).toBe(true);
    const holder = `host=unknown; pid=${process.pid}; start=darwin-start:${sim.start}; machine=unqualified`;
    assertRefusal(f, observed.result, 0, holder);
    await confirm(f);
  });
  for (const [id, field] of [
    ["ST4-D171", "machineId"],
    ["ST4-D172", "machineIdSource"],
    ["ST4-D173", "bootId"],
    ["ST4-D174", "pidNamespace"],
    ["ST4-D175", "linuxProcfsPidBound"],
    ["ST4-D176", "pid"],
    ["ST4-D177", "startIdentity"],
    ["ST4-D178", "nonce"],
    ["ST4-D179", "hostname"],
    ["ST4-D180", "platform"],
    ["ST4-D181", "domain"],
    ["ST4-D182", "version"],
    ["ST4-D183", "createdAt"],
  ] as const)
    it(id, async () => {
      const f = hold();
      changeField(f, field, false);
      sim.ticks = "202";
      sim.signal = authorityField(field) ? "ESRCH" : "live";
      assertRefusal(f, observeRefusal(f), authorityField(field) ? 0 : 2, missingHolder(field));
      await confirm(f);
    });
  it("ST4-D184", async () => {
    // Equal self spellings can coexist with an unrelated target in ancestor-numbered procfs.
    const f = hold();
    sim.ticks = "202";
    expect(
      record(f.lock).value.linuxProcfsPidBound === true && sim.selfReads > 0,
      "ST4 stationary namespace-collision fixture has matching numeric self hints, never namespace proof",
    ).toBe(true);
    assertRefusal(f, observeRefusal(f));
    await confirm(f);
  });
  it("ST4-D185", async () => {
    const f = hold(() => {
      sim.selfReads = 0;
      sim.schedule = "holder-split";
    });
    expect(
      sim.scheduleFired && record(f.lock).value.startIdentity === "linux-start-ticks:202",
      "ST4 holder fixture switches procfs after its final matching self read before capturing unrelated ticks",
    ).toBe(true);
    sim.schedule = "";
    sim.ticks = "101";
    assertRefusal(f, observeRefusal(f), 2, linuxHolder("simulated-holder", "qualified", "202"));
    await confirm(f);
  });
  it("ST4-D186", async () => {
    const f = hold();
    sim.schedule = "contender-split";
    assertRefusal(f, observeRefusal(f));
    expect(
      !sim.scheduleFired && sim.postProbeSelfReads === 0 && sim.postProbeStatReads === 0,
      "ST4 contender cannot enter the former post-signal self-check-to-stat remount window",
    ).toBe(true);
    await confirm(f);
  });
  it("ST4-D187", async () => {
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    const f = hold();
    sim.signal = "ESRCH";
    assertRefusal(
      f,
      observeRefusal(f),
      0,
      `host=simulated-holder; pid=${process.pid}; start=unknown; machine=unqualified`,
    );
    await confirm(f);
  });
  it("ST4-D188", () => {
    const help = studioDevHelp();
    expect(
      help.includes(
        "Linux also requires the same PID namespace and an absent PID (ESRCH), never mismatched start identity",
      ) &&
        help.includes("live-looking or reused Linux PIDs require explicit recovery") &&
        help.includes("Darwin permits an absent PID or mismatched process start identity"),
      "ST4 help discloses the Linux availability cost without changing Darwin's positive proof",
    ).toBe(true);
  });
});
