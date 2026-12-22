// Updates on a disk that fails the way a full disk or a container image does. The files are real, in a temp folder; only
// the one call each test names is made to fail.
import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { autoUpdateLockPath } from "./auto-update.js";
import { writeNpmInstall } from "./npm-install.test-helper.js";
import {
  runPackageManagerUpdate,
  type PackageManagerInstall,
  type PackageManagerSeams,
} from "./package-manager-update.js";
import { defaultProbeVersion } from "./staged-install.js";

/** Each hook runs before the real call and may throw in its place. */
const disk = vi.hoisted(() => ({
  onWrite: undefined as ((file: string) => void) | undefined,
}));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  const faulty = {
    writeFileSync: (...args: Parameters<typeof fs.writeFileSync>): void => {
      disk.onWrite?.(String(args[0]));
      fs.writeFileSync(...args);
    },
  };
  return { ...fs, ...faulty, default: { ...fs, ...faulty } };
});

const PACKAGE = "@future-agi/omega";
const MB = 1024 * 1024;
const roots: string[] = [];
afterEach(() => {
  disk.onWrite = undefined;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const fail = (code: string): never => {
  throw Object.assign(new Error(code), { code });
};

function installed(): { prefix: string; bin: string; env: NodeJS.ProcessEnv } {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-disk-faults-")));
  roots.push(root);
  const prefix = path.join(root, "prefix");
  writeNpmInstall(prefix, "1.0.0");
  return {
    prefix,
    bin: path.join(prefix, "bin", "omega"),
    env: { OMEGA_HOME: path.join(root, "home"), PATH: process.env["PATH"] },
  };
}

describe("a disk too full to write the update lock", () => {
  async function update(
    at: ReturnType<typeof installed>,
    args: readonly string[],
    seams: PackageManagerSeams,
  ): Promise<{ code: number; text: string }> {
    const method: PackageManagerInstall = {
      kind: "npm-registry",
      packageName: PACKAGE,
      version: "1.0.0",
      prefix: at.prefix,
    };
    let text = "";
    const stdout = { write: (value: string) => ((text += value), true) };
    const code = await runPackageManagerUpdate({
      args,
      io: { env: at.env, stdout },
      env: at.env,
      method,
      seams: {
        fetchLatestVersion: async () => "1.1.0",
        publishedSize: async () => undefined,
        platform: "linux",
        waitForLauncherExit: async () => true,
        otherInstallProcesses: () => [],
        runStep: (step) => {
          if (step.tool === "npm") writeNpmInstall(step.prefix, "1.1.0");
          return { status: 0 };
        },
        ...seams,
      },
    });
    return { code, text };
  }
  const full = (file: string): void => {
    if (path.basename(file) === "owner.json") fail("ENOSPC");
  };

  it("says how much space is needed, not that another update runs, and leaves no lock behind", async () => {
    const at = installed();
    disk.onWrite = full;
    const refused = await update(at, ["--yes"], { freeBytes: () => 0 });
    expect(refused.code).toBe(1);
    expect(refused.text).toMatch(
      /✗ not updated: it needs about \d+ MB free on the disk that holds .*, and 0 MB is free\.\n {4}omega 1\.0\.0 is still installed; nothing ran\.\n$/u,
    );
    expect(existsSync(autoUpdateLockPath(at.env))).toBe(false);
    disk.onWrite = undefined;
    expect((await update(at, ["--yes"], { freeBytes: () => 100 * MB })).text).toContain(
      "✓ updated omega 1.0.0 → 1.1.0.",
    );
  });

  it("names the lock it cannot write when the disk of the install has room", async () => {
    const at = installed();
    disk.onWrite = full;
    const refused = await update(at, ["--yes"], { freeBytes: () => 100 * MB });
    expect(refused.text).toContain(
      `✗ not updated: omega cannot write its update lock ${autoUpdateLockPath(at.env)} (ENOSPC).`,
    );
    expect(defaultProbeVersion(at.bin, at.env)).toBe("1.0.0");
  });
});
