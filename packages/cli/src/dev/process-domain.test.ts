import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { acquireStudioExportLock } from "./studio-export-lock.js";
import { writeStudioTokenFile } from "./token-file.js";

const domain = vi.hoisted(() => ({
  machine: "",
  host: "",
  namespace: "",
  boot: "",
  start: "",
  machineReadable: true,
  namespaceReadable: true,
  bootReadable: true,
  machineNewline: true,
}));
vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();
  return {
    ...actual,
    execFileSync: (file: string, args: string[]) => {
      if (
        file === "/usr/sbin/sysctl" &&
        args.includes("kern.bootsessionuuid") &&
        domain.bootReadable
      )
        return `${domain.boot}\n`;
      if (file === "/usr/sbin/ioreg" && domain.machineReadable)
        return `"IOPlatformUUID" = "${domain.machine.toUpperCase()}"`;
      if (file === "/bin/ps") return domain.start;
      throw new Error("ST4 unavailable");
    },
  };
});
vi.mock("node:os", async (original) => {
  const actual = await original<typeof import("node:os")>();
  return { ...actual, hostname: () => domain.host };
});
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return {
    ...actual,
    readlinkSync: (
      file: Parameters<typeof actual.readlinkSync>[0],
      options: Parameters<typeof actual.readlinkSync>[1],
    ) => {
      if (file === "/proc/self/ns/pid") {
        if (!domain.namespaceReadable) throw new Error("ST4 unavailable");
        return domain.namespace;
      }
      if (file === "/proc/self") return String(process.pid);
      return actual.readlinkSync(file, options);
    },
    readFileSync: (
      file: Parameters<typeof actual.readFileSync>[0],
      options: Parameters<typeof actual.readFileSync>[1],
    ) => {
      if (file === "/etc/machine-id") {
        if (!domain.machineReadable) throw new Error("ST4 unavailable");
        return `${domain.machine}${domain.machineNewline ? "\n" : ""}`;
      }
      if (file === "/proc/sys/kernel/random/boot_id") {
        if (!domain.bootReadable) throw new Error("ST4 unavailable");
        return `${domain.boot}\n`;
      }
      if (typeof file === "string" && /^\/proc\/\d+\/stat$/.test(file)) {
        return `1 (fixture) ${[...Array<string>(19).fill("0"), domain.start].join(" ")}`;
      }
      return actual.readFileSync(file, options);
    },
  };
});
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const roots: string[] = [];
beforeEach(() => {
  Object.defineProperty(process, "platform", { ...platform, value: "linux" });
  domain.machine = freshMachineId();
  domain.host = randomUUID();
  domain.boot = randomUUID();
  domain.namespace = `pid:[${101}]`;
  domain.start = String(101);
  domain.machineReadable = true;
  domain.namespaceReadable = true;
  domain.bootReadable = true;
  domain.machineNewline = true;
  // No real signals or external processes: both process-visibility domains are simulated.
  vi.spyOn(process, "kill").mockImplementation(() => true);
});
afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "ref2203-st4-domain-"));
  roots.push(root);
  const file = path.join(root, "export");
  return { root, file, lock: `${file}.lock` };
}
function record(lock: string): { entry: string; raw: string; value: Record<string, unknown> } {
  const entry = path.join(lock, readdirSync(lock)[0]!);
  const raw = readFileSync(entry, "utf8");
  return { entry, raw, value: JSON.parse(raw) as Record<string, unknown> };
}
function absentPid() {
  vi.mocked(process.kill).mockImplementation(() => {
    throw Object.assign(new Error("ST4 absent"), { code: "ESRCH" });
  });
}
function protect(change: (lock: string) => void) {
  const f = fixture();
  const value = randomUUID();
  const cleanup = writeStudioTokenFile(f.file, value);
  const release = acquireStudioExportLock(f.lock);
  change(f.lock);
  const held = record(f.lock);
  let refused = false;
  let guided = false;
  try {
    writeStudioTokenFile(f.file, randomUUID());
  } catch (error) {
    refused = (error as NodeJS.ErrnoException).code === "EEXIST";
    guided =
      error instanceof Error &&
      error.message.includes(f.lock) &&
      error.message.includes("confirm no omega dev publisher is running") &&
      error.message.includes("then remove");
  }
  let safe = true;
  try {
    cleanup();
  } catch {
    safe = false;
  }
  expect(
    refused && guided,
    "ST4 foreign or unknown domain refuses with actionable lock guidance",
  ).toBe(true);
  expect(
    safe && readFileSync(f.file, "utf8").trim() === value && record(f.lock).raw === held.raw,
    "ST4 neither publication nor cleanup steals the held generation",
  ).toBe(true);
  expect(
    vi.mocked(process.kill).mock.calls.length === 0,
    "ST4 foreign domain is refused before local PID evidence",
  ).toBe(true);
  release();
}

describe("studio export lock: the owner's machine, boot and PID namespace", () => {
  it("ST4-D01", () => {
    protect(() => {
      domain.namespace = `pid:[${202}]`;
      domain.start = String(202);
    });
  });
  it("ST4-D02", () => {
    protect(() => {
      domain.namespace = `pid:[${202}]`;
      absentPid();
    });
  });
  it("ST4-D03", () => {
    protect(() => {
      domain.machine = freshMachineId();
      absentPid();
    });
  });
  it("ST4-D04", () => {
    protect((lock) => {
      const held = record(lock);
      delete held.value.domain;
      writeFileSync(held.entry, JSON.stringify(held.value));
      absentPid();
    });
  });
  it("ST4-D05", () => {
    protect(() => {
      domain.namespaceReadable = false;
      absentPid();
    });
  });
  it("ST4-D06", () => {
    protect(() => {
      domain.machineReadable = false;
      domain.host = domain.machine;
      absentPid();
    });
  });
  it("ST4-D07", () => {
    protect(() => {
      domain.bootReadable = false;
      absentPid();
    });
  });
  it("ST4-D08", () => {
    protect((lock) => {
      const held = record(lock);
      const fields = held.value.domain as Record<string, unknown>;
      delete fields.pidNamespace;
      writeFileSync(held.entry, JSON.stringify(held.value));
      absentPid();
    });
  });
  it("ST4-D09", () => {
    const f = fixture();
    const release = acquireStudioExportLock(f.lock);
    const held = record(f.lock).value;
    const fields = held.domain as Record<string, unknown>;
    expect(
      fields.platform === "linux" &&
        fields.machineId === domain.machine &&
        fields.machineIdSource === "linux-machine-id" &&
        fields.pidNamespace === domain.namespace &&
        held.bootId === `linux:${domain.boot}`,
      "ST4 generation records every Linux domain identity and its source",
    ).toBe(true);
    absentPid();
    const nextRelease = acquireStudioExportLock(f.lock);
    const next = record(f.lock).raw;
    release();
    expect(
      record(f.lock).raw === next,
      "ST4 stale release cannot unlink the recovered generation",
    ).toBe(true);
    nextRelease();
    expect(!existsSync(f.lock), "ST4 same-domain dead owner remains recoverable").toBe(true);
  });
  it("ST4-D10", async () => {
    const f = fixture();
    const release = acquireStudioExportLock(f.lock);
    domain.start = String(202);
    const nextRelease = await r4iRecover(f);
    const next = record(f.lock).raw;
    release();
    expect(
      record(f.lock).raw === next,
      "ST4 confirmed Linux PID-reuse recovery admits only the new generation",
    ).toBe(true);
    nextRelease();
    expect(
      !existsSync(f.lock),
      "ST4 confirmed PID-reuse recovery releases its own generation",
    ).toBe(true);
  });
  it("ST4-D11", async () => {
    domain.machineReadable = false;
    const f = fixture();
    const release = acquireStudioExportLock(f.lock);
    const fields = record(f.lock).value.domain as Record<string, unknown>;
    expect(
      fields.machineIdSource === "hostname" && fields.machineId === domain.host,
      "ST4 fallback identity records hostname provenance",
    ).toBe(true);
    absentPid();
    const nextRelease = await r4gRecover(f, "unqualified");
    release();
    nextRelease();
    expect(!existsSync(f.lock), "ST4 explicit fallback recovery releases its own generation").toBe(
      true,
    );
  });
  it("ST4-D12", () => {
    protect((lock) => {
      const held = record(lock);
      const fields = held.value.domain as Record<string, unknown>;
      fields.platform = "darwin";
      writeFileSync(held.entry, JSON.stringify(held.value));
      absentPid();
    });
  });
  it("ST4-D13", () => {
    protect(() => {
      domain.machine = freshMachineId();
      domain.boot = randomUUID();
    });
  });
  it("ST4-D14", () => {
    protect(() => {
      domain.namespace = `pid:[${202}]`;
      domain.boot = randomUUID();
    });
  });
  it("ST4-D15", () => {
    protect((lock) => {
      const held = record(lock);
      const fields = held.value.domain as Record<string, unknown>;
      delete fields.machineIdSource;
      writeFileSync(held.entry, JSON.stringify(held.value));
      absentPid();
    });
  });
  it("ST4-D16", () => {
    protect((lock) => {
      const held = record(lock);
      held.value.bootId = null;
      writeFileSync(held.entry, JSON.stringify(held.value));
      absentPid();
    });
  });

  for (const [id, system, evidence] of [
    ["ST4-D17", "darwin", "different-live"],
    ["ST4-D18", "linux", "different-live"],
    ["ST4-D19", "darwin", "different-absent"],
    ["ST4-D20", "linux", "different-absent"],
    ["ST4-D21", "darwin", "current-unknown"],
    ["ST4-D22", "linux", "current-unknown"],
    ["ST4-D23", "darwin", "recorded-unknown"],
    ["ST4-D24", "linux", "recorded-unknown"],
    ["ST4-D25", "darwin", "both-unknown"],
    ["ST4-D26", "linux", "both-unknown"],
  ] as const)
    it(id, () => {
      Object.defineProperty(process, "platform", { ...platform, value: system });
      domain.machine = freshMachineId();
      domain.machineReadable = false;
      if (evidence === "recorded-unknown" || evidence === "both-unknown")
        domain.bootReadable = false;
      protect((lock) => {
        const held = record(lock).value;
        const fields = held.domain as Record<string, unknown>;
        expect(
          fields.machineIdSource === "hostname" &&
            fields.machineId === domain.host &&
            fields.pidNamespace === (system === "linux" ? domain.namespace : null),
          "ST4 collision fixture records only hostname and kernel-local namespace evidence",
        ).toBe(true);
        // The second machine/kernel deliberately has the same hostname, PID and namespace
        // inode spelling. Neither a different local start nor ESRCH proves the remote owner dead.
        domain.start = String(202);
        if (evidence === "current-unknown") domain.bootReadable = false;
        else if (evidence !== "both-unknown") {
          domain.bootReadable = true;
          domain.boot = randomUUID();
        }
        if (evidence !== "different-live") absentPid();
      });
    });

  for (const [id, system, evidence] of [
    ["ST4-D27", "darwin", "absent"],
    ["ST4-D28", "darwin", "reused"],
    ["ST4-D29", "linux", "reused"],
  ] as const)
    it(id, async () => {
      Object.defineProperty(process, "platform", { ...platform, value: system });
      domain.machine = freshMachineId();
      domain.machineReadable = false;
      const f = fixture();
      const release = acquireStudioExportLock(f.lock);
      if (evidence === "absent") absentPid();
      else domain.start = String(202);
      const nextRelease = await r4gRecover(f, "unqualified");
      const next = record(f.lock).raw;
      release();
      expect(
        record(f.lock).raw === next && vi.mocked(process.kill).mock.calls.length === 0,
        "ST4 hostname-only identity requires confirmed recovery without local PID probes",
      ).toBe(true);
      nextRelease();
      expect(!existsSync(f.lock), "ST4 fallback recovery remains generation-bound").toBe(true);
    });

  for (const [id, system] of [
    ["ST4-D30", "linux"],
    ["ST4-D31", "darwin"],
  ] as const)
    it(id, async () => {
      Object.defineProperty(process, "platform", { ...platform, value: system });
      domain.machine = freshMachineId();
      const f = fixture();
      const release = acquireStudioExportLock(f.lock);
      const held = record(f.lock).value;
      const fields = held.domain as Record<string, unknown>;
      expect(
        fields.machineId === domain.machine &&
          fields.machineIdSource ===
            (system === "linux" ? "linux-machine-id" : "darwin-platform-uuid"),
        "ST4 qualified machine identity is recorded separately from hostname and boot",
      ).toBe(true);
      domain.boot = randomUUID();
      const nextRelease = await r4gRecover(f, "qualified");
      const next = record(f.lock).raw;
      release();
      expect(
        record(f.lock).raw === next && vi.mocked(process.kill).mock.calls.length === 0,
        "ST4 qualified cross-boot recovery requires confirmation without local PID guesses",
      ).toBe(true);
      nextRelease();
      expect(
        !existsSync(f.lock),
        "ST4 qualified reboot recovery releases only its generation",
      ).toBe(true);
    });

  for (const [id, system] of [
    ["ST4-D32", "linux"],
    ["ST4-D33", "darwin"],
  ] as const)
    it(id, () => {
      Object.defineProperty(process, "platform", { ...platform, value: system });
      domain.machine = freshMachineId();
      protect(() => {
        domain.machine = freshMachineId();
        domain.boot = randomUUID();
        absentPid();
      });
    });

  it("ST4-D34", () => {
    Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
    domain.machine = "unavailable";
    protect(() => {
      domain.boot = randomUUID();
      absentPid();
    });
  });

  for (const [id, system, sameBoot] of [
    ["ST4-D35", "darwin", true],
    ["ST4-D36", "linux", true],
    ["ST4-D37", "darwin", false],
    ["ST4-D38", "linux", false],
  ] as const)
    it(id, async () => {
      Object.defineProperty(process, "platform", { ...platform, value: system });
      domain.machine = freshMachineId();
      domain.machineReadable = false;
      if (!sameBoot) {
        protect(() => {
          domain.machineReadable = true;
          domain.boot = randomUUID();
          absentPid();
        });
        return;
      }
      const f = fixture();
      const release = acquireStudioExportLock(f.lock);
      const old = record(f.lock);
      // Simulate a prior r4 owner, which did not persist the additional hostname field.
      delete (old.value.domain as Record<string, unknown>).hostname;
      writeFileSync(old.entry, JSON.stringify(old.value));
      domain.machineReadable = true;
      absentPid();
      const nextRelease = await r4gRecover(f, "unqualified");
      const next = record(f.lock).raw;
      release();
      expect(
        record(f.lock).raw === next && vi.mocked(process.kill).mock.calls.length === 0,
        "ST4 old hostname records require confirmation even after a same-boot source upgrade",
      ).toBe(true);
      nextRelease();
      expect(
        !existsSync(f.lock),
        "ST4 confirmed source-upgrade recovery releases only its own generation",
      ).toBe(true);
    });

  it("ST4-D39", () => {
    domain.machineReadable = false;
    protect(() => {
      domain.namespace = `pid:[${202}]`;
      absentPid();
    });
  });

  for (const [id, system, sameBoot] of [
    ["ST4-D40", "darwin", true],
    ["ST4-D41", "linux", true],
    ["ST4-D42", "darwin", false],
    ["ST4-D43", "linux", false],
  ] as const)
    it(id, async () => {
      Object.defineProperty(process, "platform", { ...platform, value: system });
      domain.machine = freshMachineId();
      if (!sameBoot) {
        protect(() => {
          domain.machineReadable = false;
          domain.boot = randomUUID();
          absentPid();
        });
        return;
      }
      const f = fixture();
      const release = acquireStudioExportLock(f.lock);
      domain.machineReadable = false;
      absentPid();
      const nextRelease = await r4gRecover(f, "qualified");
      const next = record(f.lock).raw;
      release();
      expect(
        record(f.lock).raw === next && vi.mocked(process.kill).mock.calls.length === 0,
        "ST4 unavailable current machine authority requires confirmation despite matching hostname and boot",
      ).toBe(true);
      nextRelease();
      expect(!existsSync(f.lock), "ST4 boot-bound fallback still releases its own generation").toBe(
        true,
      );
    });
});

function freshMachineId(): string {
  const id = randomUUID();
  return process.platform === "linux" ? id.replace(/-/g, "") : id;
}

type LinuxMachineFixture =
  | "placeholder"
  | "zero"
  | "malformed"
  | "uppercase"
  | "padded"
  | "extra-newline"
  | "empty"
  | "unreadable";
function unknownLinuxMachine(kind: LinuxMachineFixture): void {
  const valid = freshMachineId();
  const values: Record<LinuxMachineFixture, string> = {
    placeholder: ["un", "initialized"].join(""),
    zero: "0".repeat(32),
    malformed: randomUUID(),
    uppercase: "A".repeat(32),
    padded: ` ${valid}`,
    "extra-newline": `${valid}\n`,
    empty: "",
    unreadable: valid,
  };
  domain.machine = values[kind];
  domain.machineReadable = kind !== "unreadable";
}

function legacyLinuxOwner(lock: string): void {
  const held = record(lock);
  const fields = held.value.domain as Record<string, unknown>;
  fields.machineId = domain.machine;
  fields.machineIdSource = "linux-machine-id";
  writeFileSync(held.entry, JSON.stringify(held.value));
}

describe("studio export lock: invalid or unknown Linux machine ids", () => {
  for (const [id, kind] of [
    ["ST4-D44", "placeholder"],
    ["ST4-D45", "zero"],
    ["ST4-D46", "malformed"],
    ["ST4-D47", "uppercase"],
    ["ST4-D48", "padded"],
    ["ST4-D49", "extra-newline"],
    ["ST4-D50", "empty"],
    ["ST4-D51", "unreadable"],
  ] as const)
    it(id, () => {
      unknownLinuxMachine(kind);
      // Independent kernels share the image, hostname and namespace inode spelling.
      // Even ESRCH in the contender cannot prove that the held remote generation is dead.
      protect(() => {
        domain.boot = randomUUID();
        absentPid();
      });
    });

  for (const [id, kind] of [
    ["ST4-D52", "placeholder"],
    ["ST4-D53", "zero"],
    ["ST4-D54", "malformed"],
    ["ST4-D55", "uppercase"],
    ["ST4-D56", "padded"],
    ["ST4-D57", "extra-newline"],
    ["ST4-D58", "empty"],
    ["ST4-D59", "unreadable"],
  ] as const)
    it(id, async () => {
      unknownLinuxMachine(kind);
      const f = fixture();
      const release = acquireStudioExportLock(f.lock);
      const fields = record(f.lock).value.domain as Record<string, unknown>;
      expect(
        fields.machineIdSource === "hostname" && fields.machineId === domain.host,
        "ST4 invalid Linux machine evidence is recorded as hostname fallback",
      ).toBe(true);
      absentPid();
      const nextRelease = await r4gRecover(f, "unqualified");
      const next = record(f.lock).raw;
      release();
      expect(
        record(f.lock).raw === next && vi.mocked(process.kill).mock.calls.length === 0,
        "ST4 unknown machine evidence requires confirmed recovery without local PID probes",
      ).toBe(true);
      nextRelease();
      expect(!existsSync(f.lock), "ST4 fallback recovery releases only its own generation").toBe(
        true,
      );
    });

  for (const [id, newline] of [
    ["ST4-D60", true],
    ["ST4-D61", false],
  ] as const)
    it(id, async () => {
      domain.machineNewline = newline;
      const f = fixture();
      const release = acquireStudioExportLock(f.lock);
      const fields = record(f.lock).value.domain as Record<string, unknown>;
      expect(
        fields.machineIdSource === "linux-machine-id" && fields.machineId === domain.machine,
        "ST4 valid nonzero lowercase machine id remains qualified with or without terminal LF",
      ).toBe(true);
      domain.boot = randomUUID();
      const nextRelease = await r4gRecover(f, "qualified");
      const next = record(f.lock).raw;
      release();
      expect(
        record(f.lock).raw === next && vi.mocked(process.kill).mock.calls.length === 0,
        "ST4 valid machine id requires explicit cross-boot recovery without PID evidence",
      ).toBe(true);
      nextRelease();
      expect(!existsSync(f.lock), "ST4 qualified recovery releases only its own generation").toBe(
        true,
      );
    });

  for (const [id, kind] of [
    ["ST4-D62", "placeholder"],
    ["ST4-D63", "zero"],
    ["ST4-D64", "malformed"],
  ] as const)
    it(id, () => {
      unknownLinuxMachine(kind);
      protect((lock) => {
        legacyLinuxOwner(lock);
        domain.boot = randomUUID();
        absentPid();
      });
    });

  for (const [id, kind] of [
    ["ST4-D65", "placeholder"],
    ["ST4-D66", "zero"],
    ["ST4-D67", "malformed"],
  ] as const)
    it(id, async () => {
      unknownLinuxMachine(kind);
      const f = fixture();
      const release = acquireStudioExportLock(f.lock);
      legacyLinuxOwner(f.lock);
      absentPid();
      const nextRelease = await r4gRecover(f, "unqualified");
      const next = record(f.lock).raw;
      release();
      expect(
        record(f.lock).raw === next && vi.mocked(process.kill).mock.calls.length === 0,
        "ST4 old invalid qualified records require confirmed recovery without local PID probes",
      ).toBe(true);
      nextRelease();
      expect(!existsSync(f.lock), "ST4 demoted old record does not strand a same-host user").toBe(
        true,
      );
    });

  it("ST4-D68", () => {
    unknownLinuxMachine("placeholder");
    protect((lock) => {
      legacyLinuxOwner(lock);
      const held = record(lock);
      delete (held.value.domain as Record<string, unknown>).hostname;
      writeFileSync(held.entry, JSON.stringify(held.value));
      absentPid();
    });
  });
  it("ST4-D69", () => {
    unknownLinuxMachine("placeholder");
    protect(() => {
      domain.namespace = `pid:[${202}]`;
      absentPid();
    });
  });
  it("ST4-D70", () => {
    unknownLinuxMachine("placeholder");
    protect(() => {
      domain.bootReadable = false;
      absentPid();
    });
  });
});

// In these simulations, explicit operator confirmation is separate from automatic death proof.
// Policy-conflicting positives now require explicit generation confirmation.
function r4fFailure(operation: () => void, code: string): string | undefined {
  try {
    operation();
  } catch (error) {
    if (error instanceof Error && (error as NodeJS.ErrnoException).code === code)
      return error.message;
  }
  return undefined;
}
function r4fReclaimRefuses(file: string, generation: string): boolean {
  return (
    r4fFailure(() => reclaimStudioExportLock(file, generation), "EEXPORTLOCKRECLAIM") !== undefined
  );
}

describe("studio export lock: refusal message and explicit generation recovery", () => {
  for (const [id, kind, legacy] of [
    ["ST4-D71", "zero", false],
    ["ST4-D72", "placeholder", false],
    ["ST4-D73", "zero", true],
    ["ST4-D74", "placeholder", true],
  ] as const)
    it(id, () => {
      unknownLinuxMachine(kind);
      const f = fixture();
      const original = randomUUID();
      const next = randomUUID();
      const cleanup = writeStudioTokenFile(f.file, original);
      const release = acquireStudioExportLock(f.lock);
      if (legacy) legacyLinuxOwner(f.lock);
      const held = record(f.lock);
      const generation = String(held.value.nonce);
      domain.boot = randomUUID();
      absentPid();
      const message = r4fFailure(() => writeStudioTokenFile(f.file, next), "EEXIST");
      expect(
        message !== undefined &&
          message.includes(`host=${domain.host}`) &&
          message.includes(`pid=${process.pid}`) &&
          message.includes(`start=linux-start-ticks:${domain.start}`) &&
          message.includes("machine=unqualified") &&
          message.includes(`generation=${generation}`) &&
          message.includes(
            `omega dev --reclaim-export-lock ${generation} --token-file '${f.file}'`,
          ) &&
          message.includes(
            "confirm no omega dev publisher is running on any machine or PID namespace sharing this store",
          ) &&
          !message.includes(original) &&
          !message.includes(next),
        "ST4 invalid-id reboot refusal names only holder metadata and exact confirmed recovery command",
      ).toBe(true);
      expect(
        record(f.lock).raw === held.raw &&
          readFileSync(f.file, "utf8").trim() === original &&
          vi.mocked(process.kill).mock.calls.length === 0,
        "ST4 invalid-id reboot never infers death or changes publication",
      ).toBe(true);
      reclaimStudioExportLock(f.file, generation);
      expect(
        !existsSync(f.lock) && readFileSync(f.file, "utf8").trim() === original,
        "ST4 explicit recovery removes only the confirmed sidecar and never the export",
      ).toBe(true);
      const nextCleanup = writeStudioTokenFile(f.file, next);
      release();
      cleanup();
      expect(
        readFileSync(f.file, "utf8").trim() === next,
        "ST4 publication proceeds after explicit recovery and stale cleanup cannot remove it",
      ).toBe(true);
      nextCleanup();
      expect(
        !existsSync(f.file) && !existsSync(f.lock),
        "ST4 recovered publication cleans up normally",
      ).toBe(true);
    });

  it("ST4-D75", () => {
    const f = fixture();
    const release = acquireStudioExportLock(f.lock);
    const held = record(f.lock);
    expect(
      r4fReclaimRefuses(f.file, randomUUID()) && record(f.lock).raw === held.raw,
      "ST4 mismatched generation refuses without removing the actual holder",
    ).toBe(true);
    release();
  });
  it("ST4-D76", () => {
    const f = fixture();
    const release = acquireStudioExportLock(f.lock);
    const old = String(record(f.lock).value.nonce);
    release();
    const nextRelease = acquireStudioExportLock(f.lock);
    const held = record(f.lock);
    expect(
      r4fReclaimRefuses(f.file, old) && record(f.lock).raw === held.raw,
      "ST4 confirmation of an earlier generation never authorizes its replacement",
    ).toBe(true);
    nextRelease();
  });
  it("ST4-D77", () => {
    const f = fixture();
    expect(
      r4fReclaimRefuses(f.file, randomUUID()) && readdirSync(f.root).length === 0,
      "ST4 missing lock refuses rather than reporting successful recovery",
    ).toBe(true);
  });
  it("ST4-D78", () => {
    const f = fixture();
    mkdirSync(f.lock);
    expect(
      r4fReclaimRefuses(f.file, randomUUID()) && existsSync(f.lock),
      "ST4 an empty lock has no confirmed generation and explicit recovery leaves it unchanged",
    ).toBe(true);
  });
  for (const [id, malformed] of [
    ["ST4-D79", ""],
    ["ST4-D80", "../owner"],
    ["ST4-D81", "00000000-0000-0000-0000-000000000000"],
    ["ST4-D82", "uppercase"],
    ["ST4-D83", "whitespace"],
    ["ST4-D84", "missing"],
  ] as const)
    it(id, () => {
      const f = fixture();
      const release = acquireStudioExportLock(f.lock);
      const held = record(f.lock);
      const generation =
        malformed === "uppercase"
          ? `A${String(held.value.nonce).slice(1)}`
          : malformed === "whitespace"
            ? ` ${String(held.value.nonce)}`
            : malformed === "missing"
              ? (undefined as unknown as string)
              : malformed;
      expect(
        r4fReclaimRefuses(f.file, generation) && record(f.lock).raw === held.raw,
        "ST4 malformed generations cannot select or remove any owner child",
      ).toBe(true);
      release();
    });
  it("ST4-D85", () => {
    protect(() => {
      domain.machine = freshMachineId();
      domain.boot = randomUUID();
      absentPid();
    });
  });
  it("ST4-D86", () => {
    const f = fixture();
    const release = acquireStudioExportLock(f.lock);
    const held = record(f.lock);
    delete held.value.domain;
    writeFileSync(held.entry, JSON.stringify(held.value));
    const raw = record(f.lock).raw;
    absentPid();
    const message = r4fFailure(() => writeStudioTokenFile(f.file, randomUUID()), "EEXIST");
    expect(
      message !== undefined &&
        message.includes(`generation=${String(held.value.nonce)}`) &&
        message.includes("machine=unqualified") &&
        record(f.lock).raw === raw &&
        vi.mocked(process.kill).mock.calls.length === 0,
      "ST4 a legacy record without qualified identity refuses automatic reclamation",
    ).toBe(true);
    reclaimStudioExportLock(f.file, String(held.value.nonce));
    release();
    const cleanup = writeStudioTokenFile(f.file, randomUUID());
    cleanup();
    expect(
      !existsSync(f.lock) && !existsSync(f.file),
      "ST4 a legacy generation supports explicitly confirmed recovery",
    ).toBe(true);
  });
  for (const [id, proof] of [
    ["ST4-D87", "absent"],
    ["ST4-D88", "reused"],
  ] as const)
    it(id, async () => {
      const f = fixture();
      const release = acquireStudioExportLock(f.lock);
      if (proof === "absent") absentPid();
      else domain.start = String(202);
      const nextRelease =
        proof === "absent" ? acquireStudioExportLock(f.lock) : await r4iRecover(f);
      const next = record(f.lock).raw;
      release();
      expect(
        record(f.lock).raw === next && vi.mocked(process.kill).mock.calls.length === 1,
        "ST4 qualified ESRCH auto-recovers while live-looking Linux PID reuse needs explicit confirmation",
      ).toBe(true);
      nextRelease();
      expect(
        !existsSync(f.lock),
        "ST4 absent or explicitly confirmed recovery remains generation-bound",
      ).toBe(true);
    });
  it("ST4-D89", () => {
    unknownLinuxMachine("zero");
    protect(() => {
      absentPid();
    });
  });
  it("ST4-D90", () => {
    protect(() => {
      domain.boot = randomUUID();
      absentPid();
    });
  });
  it("ST4-D91", () => {
    Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
    domain.machine = freshMachineId();
    domain.bootReadable = false;
    protect(() => {
      domain.start = String(202);
      absentPid();
    });
  });
  it("ST4-D92", () => {
    const f = fixture();
    const value = randomUUID();
    const release = acquireStudioExportLock(f.lock);
    const held = record(f.lock);
    held.value.startIdentity = `private:${value}`;
    held.value.extra = value;
    (held.value.domain as Record<string, unknown>).hostname = `host\n${value}`;
    writeFileSync(held.entry, JSON.stringify(held.value));
    const message = r4fFailure(() => writeStudioTokenFile(f.file, value), "EEXIST");
    expect(
      message !== undefined &&
        !message.includes(value) &&
        message.includes("host=unknown") &&
        message.includes("start=unknown") &&
        message.includes(`generation=${String(held.value.nonce)}`),
      "ST4 diagnostics never dump opaque owner fields or export values",
    ).toBe(true);
    release();
  });
  it("ST4-D93", () => {
    const f = fixture();
    const release = acquireStudioExportLock(f.lock);
    const held = record(f.lock);
    const opaque = randomUUID();
    writeFileSync(held.entry, opaque);
    const message = r4fFailure(() => writeStudioTokenFile(f.file, randomUUID()), "EEXIST");
    expect(
      message !== undefined &&
        !message.includes(opaque) &&
        message.includes("host=unknown; pid=unknown; start=unknown") &&
        message.includes(`generation=${String(held.value.nonce)}`),
      "ST4 corrupt record content stays private while the unique generation is identified",
    ).toBe(true);
    reclaimStudioExportLock(f.file, String(held.value.nonce));
    release();
    expect(
      !existsSync(f.lock),
      "ST4 explicit recovery binds the unique child even when identity metadata is unreadable",
    ).toBe(true);
  });
  it("ST4-D94", () => {
    const f = fixture();
    const release = acquireStudioExportLock(f.lock);
    const held = record(f.lock);
    writeFileSync(path.join(f.lock, `owner-${randomUUID()}.json`), randomUUID());
    expect(
      r4fReclaimRefuses(f.file, String(held.value.nonce)) &&
        readdirSync(f.lock).length === 2 &&
        readFileSync(held.entry, "utf8") === held.raw,
      "ST4 ambiguous multi-child directories cannot be reclaimed",
    ).toBe(true);
    release();
  });
  it("ST4-D95", () => {
    const f = fixture();
    const raw = randomUUID();
    writeFileSync(f.lock, raw);
    const message = r4fFailure(
      () => writeStudioTokenFile(f.file, randomUUID()),
      "ELEGACYEXPORTLOCK",
    );
    expect(
      message !== undefined &&
        message.includes("generation=unavailable") &&
        !message.includes(raw) &&
        r4fReclaimRefuses(f.file, randomUUID()) &&
        readFileSync(f.lock, "utf8") === raw,
      "ST4 anonymous legacy files refuse both automatic and generation-based reclamation",
    ).toBe(true);
  });
  it("ST4-D96", () => {
    const f = fixture();
    const release = acquireStudioExportLock(f.lock);
    const held = record(f.lock);
    const moved = path.join(f.root, "held");
    renameSync(f.lock, moved);
    symlinkSync(moved, f.lock, "dir");
    expect(
      r4fReclaimRefuses(f.file, String(held.value.nonce)) &&
        readFileSync(path.join(moved, path.basename(held.entry)), "utf8") === held.raw,
      "ST4 sidecar symlinks never authorize removal of the target generation",
    ).toBe(true);
    release();
  });
  it("ST4-D97", () => {
    const f = fixture();
    const release = acquireStudioExportLock(f.lock);
    const held = record(f.lock);
    const moved = path.join(f.root, "record");
    renameSync(held.entry, moved);
    symlinkSync(moved, held.entry);
    expect(
      r4fReclaimRefuses(f.file, String(held.value.nonce)) &&
        readFileSync(moved, "utf8") === held.raw,
      "ST4 owner-record symlinks refuse explicit reclamation without reading or changing the target",
    ).toBe(true);
    release();
  });
  it("ST4-D98", () => {
    const f = fixture();
    const release = acquireStudioExportLock(f.lock);
    const held = record(f.lock);
    const message = r4fFailure(() => writeStudioTokenFile(f.file, randomUUID()), "EEXIST");
    expect(
      message !== undefined &&
        message.includes("machine=qualified") &&
        record(f.lock).raw === held.raw &&
        vi.mocked(process.kill).mock.calls.length === 1,
      "ST4 a positively live local holder is never automatically reclaimed",
    ).toBe(true);
    release();
  });
});

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { mkdirSync, renameSync, symlinkSync } from "node:fs";
import { reclaimStudioExportLock } from "./studio-export-lock.js";

// Confirmed recovery is separate from local death inference; the original stale-release
// and replacement-generation assertions still run against a newly held lock afterwards.
async function r4gRecover(
  f: ReturnType<typeof fixture>,
  machine: "qualified" | "unqualified",
): Promise<() => void> {
  const start = process.platform === "linux" ? "linux-start-ticks:101" : "unknown";
  await confirmExportLockRecovery(
    f.file,
    `host=${domain.host}; pid=${process.pid}; start=${start}; machine=${machine}`,
  );
  expect(
    vi.mocked(process.kill).mock.calls.length === 0,
    "ST4 explicit recovery never uses local PID evidence",
  ).toBe(true);
  return acquireStudioExportLock(f.lock);
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { confirmExportLockRecovery } from "./export-confirmation-fixture.js";

// A Linux reused PID is live-looking, not positive death proof: first refuse, then confirm explicitly.
async function r4iRecover(f: ReturnType<typeof fixture>): Promise<() => void> {
  const probes = vi.mocked(process.kill).mock.calls.length;
  await confirmExportLockRecovery(
    f.file,
    `host=${domain.host}; pid=${process.pid}; start=linux-start-ticks:101; machine=qualified`,
  );
  expect(
    vi.mocked(process.kill).mock.calls.length === probes + 1,
    "ST4 Linux PID reuse refuses after one signal probe and explicit recovery adds no probes",
  ).toBe(true);
  return acquireStudioExportLock(f.lock);
}
