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
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { acquireStudioExportLock } from "./studio-export-lock.js";
import { writeStudioTokenFile } from "./token-file.js";

const os = vi.hoisted(() => ({
  boot: "",
  machine: "",
  calendar: "",
  start: "",
  bootAvailable: true,
  startAvailable: true,
  queried: [] as string[],
}));
vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();
  return {
    ...actual,
    execFileSync: (file: string, args: string[]) => {
      if (file === "/usr/sbin/sysctl") {
        os.queried.push(args.join(" "));
        if (!os.bootAvailable) throw new Error("BL3 unavailable");
        return args.includes("kern.bootsessionuuid") ? `${os.boot}\n` : os.calendar;
      }
      if (file === "/usr/sbin/ioreg") return `"IOPlatformUUID" = "${os.machine}"`;
      if (file === "/bin/ps" && os.startAvailable) return os.start;
      throw new Error("BL3 unavailable");
    },
  };
});
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return {
    ...actual,
    readFileSync: (
      file: Parameters<typeof actual.readFileSync>[0],
      options: Parameters<typeof actual.readFileSync>[1],
    ) => {
      if (file === "/proc/sys/kernel/random/boot_id") {
        os.queried.push(String(file));
        if (!os.bootAvailable) throw new Error("BL3 unavailable");
        return `${os.boot}\n`;
      }
      if (typeof file === "string" && /^\/proc\/\d+\/stat$/.test(file)) {
        if (!os.startAvailable) throw new Error("BL3 unavailable");
        return `1 (fixture) ${[...Array<string>(19).fill("0"), os.start].join(" ")}`;
      }
      return actual.readFileSync(file, options);
    },
  };
});

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const roots: string[] = [];
beforeEach(() => {
  os.boot = randomUUID();
  os.machine = randomUUID();
  os.calendar = "{ sec = 1000, usec = 0 }";
  os.start = "Mon Nov 2 10:00:00 2026";
  os.bootAvailable = true;
  os.startAvailable = true;
  os.queried.length = 0;
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  // This test never signals a real process; every owner is synthetic and every liveness probe is intercepted.
  vi.spyOn(process, "kill").mockImplementation(() => true);
});
afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "ref2203-bl3-"));
  roots.push(root);
  return { root, file: path.join(root, "export"), lock: path.join(root, "export.lock") };
}
function owner(lock: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path.join(lock, readdirSync(lock)[0]!), "utf8")) as Record<
    string,
    unknown
  >;
}
function seed(lock: string, bootId: string | null, startIdentity: string) {
  const nonce = randomUUID();
  mkdirSync(lock, { mode: 0o700 });
  // Keep the qualified Darwin fixture; changed or missing boot evidence now requires
  // explicit generation confirmation. Hostname-only collisions have separate ST4-D controls.
  writeFileSync(
    path.join(lock, `owner-${nonce}.json`),
    JSON.stringify({
      version: 1,
      nonce,
      pid: process.pid,
      bootId,
      startIdentity,
      createdAt: 1,
      domain: {
        platform: process.platform,
        machineId: process.platform === "darwin" ? os.machine : hostname(),
        machineIdSource: process.platform === "darwin" ? "darwin-platform-uuid" : "hostname",
        pidNamespace: null,
      },
    }),
    { mode: 0o600 },
  );
}
function refused(lock: string) {
  try {
    const release = acquireStudioExportLock(lock);
    release();
    return false;
  } catch (error) {
    return (
      error instanceof Error &&
      (error as NodeJS.ErrnoException).code === "EEXIST" &&
      error.message.includes("--token-file")
    );
  }
}
function acquired(lock: string) {
  try {
    const release = acquireStudioExportLock(lock);
    release();
    return true;
  } catch {
    return false;
  }
}

describe("studio export lock: boot identity of the owner", () => {
  it("BL3-01", () => {
    Object.defineProperty(process, "platform", { ...platform, value: "linux" });
    os.start = "12345";
    const f = fixture();
    const release = acquireStudioExportLock(f.lock);
    const record = owner(f.lock);
    expect(
      record.bootId === `linux:${os.boot}` &&
        os.queried.includes("/proc/sys/kernel/random/boot_id"),
      "BL3 Linux uses the stable kernel boot-id source",
    ).toBe(true);
    release();
  });

  it("BL3-02", () => {
    const f = fixture();
    const release = acquireStudioExportLock(f.lock);
    const first = owner(f.lock);
    os.calendar = "{ sec = 5000, usec = 0 }";
    expect(
      refused(f.lock) && owner(f.lock).nonce === first.nonce,
      "BL3 a Darwin clock step cannot reclaim a live owner",
    ).toBe(true);
    expect(
      first.bootId === `darwin-bootsessionuuid:${os.boot}` &&
        os.queried.every((query) => query === "-n kern.bootsessionuuid"),
      "BL3 Darwin uses bootsessionuuid and never boottime",
    ).toBe(true);
    release();
  });

  it("BL3-03", () => {
    const f = fixture();
    const value = randomUUID();
    const cleanup = writeStudioTokenFile(f.file, value);
    const release = acquireStudioExportLock(f.lock);
    const nonce = owner(f.lock).nonce;
    os.calendar = "{ sec = 9000, usec = 0 }";
    let refusedPublish = false;
    try {
      writeStudioTokenFile(f.file, randomUUID());
    } catch (error) {
      refusedPublish = (error as NodeJS.ErrnoException).code === "EEXIST";
    }
    let cleanupSafe = true;
    try {
      cleanup();
    } catch {
      cleanupSafe = false;
    }
    expect(
      refusedPublish &&
        cleanupSafe &&
        readFileSync(f.file, "utf8").trim() === value &&
        owner(f.lock).nonce === nonce,
      "BL3 clock changes permit neither publication nor cleanup to steal the critical section",
    ).toBe(true);
    release();
  });

  it("BL3-04", () => {
    const f = fixture();
    seed(f.lock, "darwin:1000:0", `darwin-start:${os.start}`);
    expect(
      refused(f.lock) && existsSync(f.lock),
      "BL3 older boottime records are not comparable stable boot evidence",
    ).toBe(true);
  });

  it("BL3-05", async () => {
    const f = fixture();
    seed(f.lock, `darwin-bootsessionuuid:${randomUUID()}`, `darwin-start:${os.start}`);
    expect(
      await r4gBootRecovery(f, true),
      "BL3 changed boot requires generation refusal and explicit recovery",
    ).toBe(true);
  });

  it("BL3-06", () => {
    const f = fixture();
    seed(f.lock, `linux:${randomUUID()}`, `darwin-start:${os.start}`);
    expect(refused(f.lock), "BL3 different stable source kinds never constitute reboot proof").toBe(
      true,
    );
  });

  it("BL3-07", async () => {
    const f = fixture();
    os.bootAvailable = false;
    seed(f.lock, null, "darwin-start:older process");
    expect(
      await r4gBootRecovery(f, false),
      "BL3 missing boot requires explicit recovery despite a changed process identity",
    ).toBe(true);
  });

  it("BL3-08", () => {
    const f = fixture();
    os.bootAvailable = false;
    seed(f.lock, null, `darwin-start:${os.start}`);
    expect(
      refused(f.lock),
      "BL3 unavailable boot id never overrides a live matching start identity",
    ).toBe(true);
  });

  it("BL3-09", () => {
    const f = fixture();
    os.bootAvailable = false;
    os.startAvailable = false;
    seed(f.lock, null, `instance:${randomUUID()}`);
    vi.mocked(process.kill).mockImplementation(() => {
      throw Object.assign(new Error("BL3 absent"), { code: "ESRCH" });
    });
    expect(
      refused(f.lock),
      "BL3 no boot or start identity refuses even an unverified absent PID",
    ).toBe(true);
  });

  it("BL3-10", () => {
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    const f = fixture();
    const release = acquireStudioExportLock(f.lock);
    expect(
      owner(f.lock).bootId === null && os.queried.length === 0,
      "BL3 Windows records boot identity as unavailable",
    ).toBe(true);
    release();
    seed(f.lock, null, `instance:${randomUUID()}`);
    vi.mocked(process.kill).mockImplementation(() => {
      throw Object.assign(new Error("BL3 absent"), { code: "ESRCH" });
    });
    expect(
      refused(f.lock),
      "BL3 Windows does not reclaim without a verifiable start identity",
    ).toBe(true);
  });

  it("BL3-11", () => {
    const f = fixture();
    os.startAvailable = false;
    seed(f.lock, `darwin-bootsessionuuid:${os.boot}`, `instance:${randomUUID()}`);
    vi.mocked(process.kill).mockImplementation(() => {
      throw Object.assign(new Error("BL3 absent"), { code: "ESRCH" });
    });
    expect(acquired(f.lock), "BL3 a same stable boot and dead PID still permit recovery").toBe(
      true,
    );
  });

  it("BL3-12", () => {
    const f = fixture();
    os.startAvailable = false;
    seed(f.lock, `darwin-bootsessionuuid:${os.boot}`, `instance:${randomUUID()}`);
    expect(refused(f.lock), "BL3 live PID with unknown start identity remains protected").toBe(
      true,
    );
  });

  it("BL3-13", async () => {
    const f = fixture();
    os.bootAvailable = false;
    seed(f.lock, null, `darwin-start:${os.start}`);
    vi.mocked(process.kill).mockImplementation(() => {
      throw Object.assign(new Error("BL3 absent"), { code: "ESRCH" });
    });
    expect(
      await r4gBootRecovery(f, true),
      "BL3 missing boot requires explicit recovery despite an absent PID",
    ).toBe(true);
  });
});

async function r4gBootRecovery(
  f: ReturnType<typeof fixture>,
  knownStart: boolean,
): Promise<boolean> {
  await confirmExportLockRecovery(
    f.file,
    `host=unknown; pid=${process.pid}; start=${knownStart ? `darwin-start:${os.start}` : "unknown"}; machine=qualified`,
  );
  expect(
    vi.mocked(process.kill).mock.calls.length === 0,
    "BL3 changed or missing boot never authorizes a local PID probe",
  ).toBe(true);
  return !existsSync(f.lock) && !existsSync(f.file);
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { confirmExportLockRecovery } from "./export-confirmation-fixture.js";
