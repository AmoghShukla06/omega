// `omega update` and the launch refresh for Homebrew and npm installs. Homebrew runs are a fake `brew` placed at
// `<temp prefix>/bin/brew` (omega runs the prefix's own brew by absolute path, never one from PATH); npm runs go
// through a runStep seam. No test reaches a real brew, a real npm or the network.
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { autoUpdateLockPath } from "./auto-update.js";
import {
  BACKGROUND_STEP_TIMEOUT_MS,
  backgroundUpdateRefusal,
  defaultRunStep,
  homebrewKegOf,
  otherBundleProcesses,
  npmUpdateChannel,
  otherInstallProcesses,
  runPackageManagerUpdate,
  type PackageManagerInstall,
  type PackageManagerSeams,
  type PackageManagerStep,
} from "./package-manager-update.js";
import { cachedUpdateNotice, readUpdateCheckState } from "./start-notice.js";
import { detectInstallMethod, maybeShowUpdateNotice } from "./update-command.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  vi.unstubAllGlobals();
});

function scratch(): string {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-pm-update-")));
  roots.push(root);
  return root;
}

function capture(env: NodeJS.ProcessEnv): {
  io: { env: NodeJS.ProcessEnv; stdout: { write(value: string): boolean } };
  text: () => string;
} {
  let out = "";
  return {
    io: {
      env,
      stdout: {
        write: (value: string) => {
          out += value;
          return true;
        },
      },
    },
    text: () => out,
  };
}

const MANIFEST = {
  name: "@future-agi/omega",
  version: "1.0.1",
  type: "module",
  bin: { omega: "./omega-launch.cjs" },
  omegaRelease: {
    schemaVersion: 1,
    published: {
      cli: "@future-agi/omega",
      core: "@future-agi/omega-core",
      sdk: "@future-agi/omega-sdk",
    },
  },
};

/** Homebrew's layout for the formula: `<prefix>/Cellar/omega/<version>/libexec/omega-launch.cjs` beside its receipt. */
function homebrewLayout(root: string, version = "1.0.1", receipt = true): string {
  const keg = path.join(root, "Cellar", "omega", version);
  mkdirSync(path.join(keg, "libexec"), { recursive: true });
  if (receipt) writeFileSync(path.join(keg, "INSTALL_RECEIPT.json"), "{}\n");
  writeFileSync(
    path.join(keg, "libexec", "package.json"),
    JSON.stringify({ ...MANIFEST, version }),
  );
  writeFileSync(path.join(keg, "libexec", "omega-launch.cjs"), "// entry\n");
  return path.join(keg, "libexec", "omega-launch.cjs");
}

/**
 * A fake brew at `<prefix>/bin/brew`: logs each call (argv and the two HOMEBREW_* settings) and, on `upgrade`, links
 * `<prefix>/bin/omega` to report NEW_VERSION. FAIL_ON names a subcommand that exits 7.
 */
function fakeBrew(prefix: string): string {
  mkdirSync(path.join(prefix, "bin"), { recursive: true });
  const log = path.join(prefix, "brew.log");
  const brew = path.join(prefix, "bin", "brew");
  writeFileSync(
    brew,
    [
      "#!/bin/sh",
      `printf '%s|%s|%s\\n' "$*" "\${HOMEBREW_NO_AUTO_UPDATE:-}" "\${HOMEBREW_NO_INSTALL_CLEANUP:-}" >> '${log}'`,
      'if [ "$1" = "$FAIL_ON" ]; then echo "Error: simulated" >&2; exit 7; fi',
      'if [ "$1" = "$SLOW_ON" ]; then sleep 1; fi',
      `if [ "$1" = upgrade ]; then printf '#!/bin/sh\\necho %s\\n' "$NEW_VERSION" > '${prefix}/bin/omega'; chmod +x '${prefix}/bin/omega'; fi`,
      "",
    ].join("\n"),
  );
  chmodSync(brew, 0o755);
  return log;
}

const brewCalls = (log: string): string[] =>
  existsSync(log) ? readFileSync(log, "utf8").trimEnd().split("\n") : [];

describe("install-method detection", () => {
  it("a keg under <prefix>/Cellar/omega/<version>/ with Homebrew's receipt is Homebrew's, at that prefix", () => {
    const root = scratch();
    const entry = homebrewLayout(root);
    expect(detectInstallMethod(entry)).toEqual({
      kind: "homebrew",
      formula: "future-agi/tap/omega",
      version: "1.0.1",
      prefix: root,
    });
    expect(
      homebrewKegOf("/home/dev/.linuxbrew/Cellar/omega/1.4.0_1/libexec/omega.mjs", () => true),
    ).toEqual({ prefix: "/home/dev/.linuxbrew", kegVersion: "1.4.0_1" });
  });

  it("a Cellar path with no Homebrew receipt is not Homebrew's (any directory can be named Cellar)", () => {
    const root = scratch();
    const entry = homebrewLayout(root, "1.0.1", false);
    expect(homebrewKegOf(entry)).toBeUndefined();
    expect(detectInstallMethod(entry).kind).not.toBe("homebrew");
  });

  it("a global npm install under Homebrew's prefix is npm's, even with HOMEBREW_PREFIX set", () => {
    const root = scratch();
    const pkg = path.join(root, "lib", "node_modules", "@future-agi", "omega");
    mkdirSync(pkg, { recursive: true });
    writeFileSync(path.join(pkg, "package.json"), JSON.stringify(MANIFEST));
    writeFileSync(path.join(pkg, "omega-launch.cjs"), "// entry\n");
    vi.stubEnv("HOMEBREW_PREFIX", root);
    try {
      expect(detectInstallMethod(path.join(pkg, "omega-launch.cjs"))).toEqual({
        kind: "npm-registry",
        packageName: "@future-agi/omega",
        version: "1.0.1",
        prefix: root,
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("a copy in a project's node_modules is npm's with no global prefix", () => {
    const root = scratch();
    const pkg = path.join(root, "app", "node_modules", "@future-agi", "omega");
    mkdirSync(pkg, { recursive: true });
    writeFileSync(path.join(pkg, "package.json"), JSON.stringify(MANIFEST));
    writeFileSync(path.join(pkg, "omega-launch.cjs"), "// entry\n");
    expect(detectInstallMethod(path.join(pkg, "omega-launch.cjs"))).toEqual({
      kind: "npm-registry",
      packageName: "@future-agi/omega",
      version: "1.0.1",
    });
  });
});

describe("omega update on a Homebrew install", () => {
  function brewInstall(): {
    root: string;
    log: string;
    method: PackageManagerInstall;
    env: NodeJS.ProcessEnv;
  } {
    const root = scratch();
    homebrewLayout(root);
    const log = fakeBrew(root);
    return {
      root,
      log,
      method: { kind: "homebrew", formula: "future-agi/tap/omega", version: "1.0.1", prefix: root },
      env: { OMEGA_HOME: path.join(root, "home"), PATH: "/usr/bin:/bin", NEW_VERSION: "1.4.0" },
    };
  }
  const latest: PackageManagerSeams = { fetchLatestVersion: async () => "1.4.0" };

  it("prints each command, runs the prefix's brew update then upgrade (no auto-update, no cleanup), and reports old → new", async () => {
    const { root, log, method, env } = brewInstall();
    const out = capture(env);
    expect(
      await runPackageManagerUpdate({ args: [], io: out.io, env, method, seams: latest }),
      out.text(),
    ).toBe(0);
    expect(brewCalls(log)).toEqual(["update||", "upgrade future-agi/tap/omega|1|1"]);
    expect(out.text()).toContain(`$ ${root}/bin/brew update\n`);
    expect(out.text()).toContain(
      `$ HOMEBREW_NO_AUTO_UPDATE=1 HOMEBREW_NO_INSTALL_CLEANUP=1 ${root}/bin/brew upgrade future-agi/tap/omega\n`,
    );
    expect(out.text()).toContain("✓ updated omega 1.0.1 → 1.4.0.");
    expect(out.text()).toContain("brew cleanup omega");
    expect(readUpdateCheckState(env)).toMatchObject({
      latestVersion: "1.4.0",
      updateAvailable: false,
      installedBy: "homebrew",
    });
  });

  it("stops after a failed brew update and leaves the install alone", async () => {
    const { log, method, env } = brewInstall();
    const out = capture({ ...env, FAIL_ON: "update" });
    expect(
      await runPackageManagerUpdate({
        args: [],
        io: out.io,
        env: { ...env, FAIL_ON: "update" },
        method,
        seams: latest,
      }),
    ).toBe(1);
    expect(brewCalls(log)).toEqual(["update||"]);
    expect(out.text()).toContain(
      "failed (exit 7). omega 1.0.1 is still installed; nothing after it ran.",
    );
  });

  it("waits for a running background update instead of running brew beside it", async () => {
    const { log, method, env } = brewInstall();
    mkdirSync(autoUpdateLockPath(env), { recursive: true });
    writeFileSync(
      path.join(autoUpdateLockPath(env), "owner.json"),
      JSON.stringify({ pid: process.pid, createdAt: Date.now() }),
    );
    const out = capture(env);
    expect(
      await runPackageManagerUpdate({ args: [], io: out.io, env, method, seams: latest }),
    ).toBe(1);
    expect(brewCalls(log)).toEqual([]);
    expect(out.text()).toContain("another omega update is running");
    expect(existsSync(autoUpdateLockPath(env))).toBe(true); // the other update's lock is left alone
  });

  it("holds the update lock while brew runs, and releases it after", async () => {
    const { method, env } = brewInstall();
    const held: boolean[] = [];
    const out = capture(env);
    expect(
      await runPackageManagerUpdate({
        args: [],
        io: out.io,
        env,
        method,
        seams: {
          ...latest,
          runStep: (step, output, stepEnv, timeoutMs) => {
            held.push(existsSync(autoUpdateLockPath(env)));
            return defaultRunStep(step, output, stepEnv, timeoutMs);
          },
        },
      }),
      out.text(),
    ).toBe(0);
    expect(held).toEqual([true, true]);
    expect(existsSync(autoUpdateLockPath(env))).toBe(false);
  });

  it("puts no time limit on brew in the foreground; only the background run has one", async () => {
    const { method, env } = brewInstall();
    const limits: Array<number | undefined> = [];
    const out = capture(env);
    await runPackageManagerUpdate({
      args: [],
      io: out.io,
      env,
      method,
      seams: {
        ...latest,
        runStep: (step, output, stepEnv, timeoutMs) => {
          limits.push(timeoutMs);
          return defaultRunStep(step, output, stepEnv, timeoutMs);
        },
      },
    });
    expect(limits).toEqual([undefined, undefined]);
    // The real runner honours the limit it is given, and runs to the end without one.
    const upgrade: PackageManagerStep = {
      tool: "brew",
      brew: path.join(method.prefix!, "bin", "brew"),
      args: ["update"],
      env: {},
    };
    const slow = { ...env, SLOW_ON: "update" };
    const fd = openSync(path.join(method.prefix!, "step.log"), "w");
    try {
      expect(defaultRunStep(upgrade, { fd }, slow, 100).status).toBeNull();
      expect(defaultRunStep(upgrade, { fd }, slow, undefined).status).toBe(0);
    } finally {
      closeSync(fd);
    }
  });

  it("runs nothing when the tap already has this version", async () => {
    const { log, method, env } = brewInstall();
    const out = capture(env);
    expect(
      await runPackageManagerUpdate({
        args: [],
        io: out.io,
        env,
        method,
        seams: { fetchLatestVersion: async () => "1.0.1" },
      }),
    ).toBe(0);
    expect(brewCalls(log)).toEqual([]);
    expect(out.text()).toContain("already up to date (omega 1.0.1)");
  });

  it("never runs sudo: a Cellar the user cannot write gets the commands to run by hand", async () => {
    const { log, method, env } = brewInstall();
    const out = capture(env);
    expect(
      await runPackageManagerUpdate({
        args: [],
        io: out.io,
        env,
        method,
        seams: { ...latest, writable: () => false },
      }),
    ).toBe(1);
    expect(brewCalls(log)).toEqual([]);
    expect(out.text()).toContain("omega never runs sudo");
    expect(out.text()).toContain("brew upgrade future-agi/tap/omega");
  });

  it("the launch refresh only records the new version: the notice names the brew command, and brew never runs", async () => {
    const { log, method, env } = brewInstall();
    const out = capture(env);
    expect(
      await runPackageManagerUpdate({
        args: ["--check", "--background"],
        io: out.io,
        env,
        method,
        seams: { ...latest, waitForLauncherExit: async () => true },
      }),
    ).toBe(0);
    expect(out.text()).toBe("");
    expect(brewCalls(log)).toEqual([]);
    const state = readUpdateCheckState(env);
    expect(state).toMatchObject({
      latestVersion: "1.4.0",
      updateAvailable: true,
      installedBy: "homebrew",
    });
    expect(cachedUpdateNotice(state)).toBe(
      "↑ omega 1.4.0 is available — run `omega update` (it runs `brew upgrade future-agi/tap/omega`)",
    );
  });
});

describe("omega update on a Windows global npm install", () => {
  it("runs npm, verifies the Windows node_modules manifest, and tells the user to restart", async () => {
    const root = scratch();
    const prefix = path.join(root, "prefix");
    const packageRoot = path.join(prefix, "node_modules", "futureagi-omega");
    mkdirSync(packageRoot, { recursive: true });
    writeFileSync(path.join(packageRoot, "package.json"), JSON.stringify({ version: "1.0.1" }));
    const method: PackageManagerInstall = {
      kind: "npm-registry",
      packageName: "futureagi-omega",
      version: "1.0.1",
      prefix,
    };
    const env = { OMEGA_HOME: path.join(root, "home") };
    const out = capture(env);
    const steps: PackageManagerStep[] = [];
    expect(
      await runPackageManagerUpdate({
        args: ["--yes"],
        io: out.io,
        env,
        method,
        seams: {
          platform: "win32",
          fetchLatestVersion: async () => "1.4.0",
          writable: () => true,
          runStep: (step) => {
            steps.push(step);
            writeFileSync(path.join(packageRoot, "package.json"), JSON.stringify({ version: "1.4.0" }));
            return { status: 0 };
          },
        },
      }),
      out.text(),
    ).toBe(0);
    expect(steps).toEqual([{ tool: "npm", prefix, packageName: "futureagi-omega" }]);
    expect(out.text()).toContain("✓ updated omega 1.0.1 → 1.4.0.");
    expect(out.text()).toContain("restart omega to use the new version");
  });

  it("restores the recorded npm version when the Windows update fails", async () => {
    const root = scratch();
    const prefix = path.join(root, "prefix");
    const method: PackageManagerInstall = {
      kind: "npm-registry",
      packageName: "futureagi-omega",
      version: "1.0.1",
      prefix,
    };
    const env = { OMEGA_HOME: path.join(root, "home") };
    const out = capture(env);
    const restored: string[] = [];
    expect(
      await runPackageManagerUpdate({
        args: ["--yes"],
        io: out.io,
        env,
        method,
        seams: {
          platform: "win32",
          fetchLatestVersion: async () => "1.4.0",
          writable: () => true,
          runStep: () => ({ status: 1 }),
          restoreStep: (step, version) => {
            restored.push(`${step.packageName}@${version}`);
            return { status: 0 };
          },
        },
      }),
      out.text(),
    ).toBe(1);
    expect(restored).toEqual(["futureagi-omega@1.0.1"]);
    expect(out.text()).toContain("omega 1.0.1 was restored");
  });
});

describe("the launch refresh on a global npm install", () => {
  function npmInstall(): {
    root: string;
    prefix: string;
    method: PackageManagerInstall;
    env: NodeJS.ProcessEnv;
  } {
    const root = scratch();
    const prefix = path.join(root, "prefix");
    const pkg = path.join(prefix, "lib", "node_modules", "@future-agi", "omega");
    mkdirSync(pkg, { recursive: true });
    writeFileSync(
      path.join(pkg, "package.json"),
      JSON.stringify({ name: "@future-agi/omega", version: "1.0.1" }),
    );
    return {
      root,
      prefix,
      method: { kind: "npm-registry", packageName: "@future-agi/omega", version: "1.0.1", prefix },
      env: { OMEGA_HOME: path.join(root, "home") },
    };
  }
  function seams(
    steps: PackageManagerStep[],
    overrides: Partial<PackageManagerSeams> = {},
  ): PackageManagerSeams {
    return {
      fetchLatestVersion: async () => "1.4.0",
      runStep: (step, output) => {
        steps.push(step);
        if (typeof output === "object") writeFileSync(output.fd, "added 1 package\n");
        return { status: 0 };
      },
      probeVersion: () => "1.4.0",
      waitForLauncherExit: async () => true,
      otherInstallProcesses: () => [],
      platform: "linux",
      ...overrides,
    };
  }

  it("runs a global npm update on Windows", async () => {
    const { method, env, prefix } = npmInstall();
    const steps: PackageManagerStep[] = [];
    const out = capture(env);
    expect(
      await runPackageManagerUpdate({
        args: [],
        io: out.io,
        env,
        method,
        seams: seams(steps, { platform: "win32", writable: () => true }),
      }),
    ).toBe(0);
    expect(steps).toEqual([{ tool: "npm", prefix, packageName: "@future-agi/omega" }]);
    expect(out.text()).toContain("installed by npm (omega 1.0.1) (channel latest); updating with npm");
    expect(out.text()).toContain("✓ updated omega 1.0.1 → 1.4.0.");
  });

  it("uses the configured npm channel for checks, installs, and the cached notice", async () => {
    const { method, env } = npmInstall();
    const configured = { ...env, OMEGA_RELEASE_CHANNEL: "next" };
    const steps: PackageManagerStep[] = [];
    const out = capture(configured);
    const usedChannels: Array<string | undefined> = [];
    const result = await runPackageManagerUpdate({
      args: [],
      io: out.io,
      env: configured,
      method,
      seams: seams(steps, {
        fetchLatestVersion: async (target) => {
          usedChannels.push(target.channel);
          return "1.4.0";
        },
        probeVersion: () => "1.4.0",
      }),
    });

    expect(result).toBe(0);
    expect(npmUpdateChannel(method, configured)).toBe("next");
    expect(usedChannels).toEqual(["next"]);
    expect(steps).toEqual([{
      tool: "npm",
      prefix: method.prefix,
      packageName: "@future-agi/omega",
      channel: "next",
    }]);
    expect(out.text()).toContain("channel next");
    expect(out.text()).toContain("@future-agi/omega@next");
    expect(cachedUpdateNotice({
      latestVersion: "1.4.0",
      updateAvailable: true,
      installedBy: "npm",
      updateChannel: "next",
    })).toContain("npm channel next");
  });

  it("derives the npm channel from an installed prerelease when no channel is configured", () => {
    const method: PackageManagerInstall = {
      kind: "npm-registry",
      packageName: "@future-agi/omega",
      version: "1.4.0-beta.2",
      prefix: "/usr/local",
    };
    expect(npmUpdateChannel(method, {})).toBe("beta");
  });

  it("waits for the launching session, updates under the lock, logs npm's output and announces it once", async () => {
    const { prefix, method, env } = npmInstall();
    const steps: PackageManagerStep[] = [];
    let waited = false;
    const order: string[] = [];
    const s = seams(steps, {
      waitForLauncherExit: async () => {
        waited = true;
        order.push("wait");
        return true;
      },
      runStep: (step, output) => {
        order.push("npm");
        expect(existsSync(autoUpdateLockPath(env))).toBe(true);
        steps.push(step);
        if (typeof output === "object") writeFileSync(output.fd, "added 1 package\n");
        return { status: 0 };
      },
    });
    expect(
      await runPackageManagerUpdate({
        args: ["--check", "--background"],
        io: capture(env).io,
        env,
        method,
        seams: s,
      }),
    ).toBe(0);
    expect(waited).toBe(true);
    expect(order).toEqual(["wait", "npm"]);
    expect(steps).toEqual([{ tool: "npm", prefix, packageName: "@future-agi/omega" }]);
    expect(readFileSync(path.join(env["OMEGA_HOME"]!, "auto-update.log"), "utf8")).toBe(
      "added 1 package\n",
    );
    expect(existsSync(autoUpdateLockPath(env))).toBe(false);
    expect(
      JSON.parse(
        readFileSync(path.join(env["OMEGA_HOME"]!, "registry-install-history.json"), "utf8"),
      ).entries,
    ).toEqual([
      expect.objectContaining({ packageName: "@future-agi/omega", version: "1.0.1", prefix }),
    ]);

    // The next launch shows what changed, once.
    const first = capture(env);
    maybeShowUpdateNotice(first.io, tmpdir(), env, {
      spawn: () => ({ unref: () => undefined }),
      detectMethod: () => method,
      interactive: false,
    });
    expect(first.text()).toBe(
      "✓ omega updated itself 1.0.1 → 1.4.0 with npm; changes: https://github.com/future-agi/omega/releases/tag/v1.4.0 (`omega update rollback --yes` goes back)\n",
    );
    const second = capture(env);
    maybeShowUpdateNotice(second.io, tmpdir(), env, {
      spawn: () => ({ unref: () => undefined }),
      detectMethod: () => method,
      interactive: false,
    });
    expect(second.text()).toBe("");
  });

  it("gives npm the background time limit", async () => {
    const { method, env } = npmInstall();
    const limits: Array<number | undefined> = [];
    const steps: PackageManagerStep[] = [];
    await runPackageManagerUpdate({
      args: ["--check", "--background"],
      io: capture(env).io,
      env,
      method,
      seams: seams(steps, {
        runStep: (_step, _output, _env, timeoutMs) => {
          limits.push(timeoutMs);
          return { status: 0 };
        },
      }),
    });
    expect(limits).toEqual([BACKGROUND_STEP_TIMEOUT_MS]);
  });

  it("does not replace the package while another omega runs from this install, or when it cannot tell", async () => {
    for (const others of [[4242], undefined] as const) {
      const { method, env } = npmInstall();
      const steps: PackageManagerStep[] = [];
      expect(
        await runPackageManagerUpdate({
          args: ["--check", "--background"],
          io: capture(env).io,
          env,
          method,
          seams: seams(steps, { otherInstallProcesses: () => others }),
        }),
      ).toBe(0);
      expect(steps, String(others)).toEqual([]);
      expect(readUpdateCheckState(env)?.updateAvailable, String(others)).toBe(true); // the notice stays
    }
  });

  it("finds another process running this install by its command line, and never itself", async () => {
    if (process.platform !== "linux" && process.platform !== "darwin") return;
    const { prefix, method } = npmInstall();
    const bin = path.join(prefix, "bin", "omega");
    const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)", bin, "chat"], {
      stdio: "ignore",
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(otherInstallProcesses(method)).toEqual([other.pid]);
      expect(otherInstallProcesses(method, process.platform, other.pid!)).toEqual([]);
      expect(otherInstallProcesses({ ...method, prefix: path.join(prefix, "elsewhere") })).toEqual(
        [],
      );
    } finally {
      other.kill();
    }
  });

  it("finds another process running the standalone bundle by its launcher or entry path", async () => {
    if (process.platform !== "linux" && process.platform !== "darwin") return;
    const { root } = npmInstall();
    const installDir = path.join(root, "bundle");
    const launcher = path.join(installDir, "omega-launch.cjs");
    mkdirSync(installDir, { recursive: true });
    const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)", launcher, "chat"], {
      stdio: "ignore",
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 200));
      mkdirSync(path.join(installDir, ".omega-sessions"), { recursive: true });
      writeFileSync(path.join(installDir, ".omega-sessions", String(other.pid)), "");
      expect(otherBundleProcesses(installDir)).toEqual([other.pid]);
      expect(otherBundleProcesses(installDir, "win32")).toEqual([other.pid]);
      expect(otherBundleProcesses(installDir, process.platform, other.pid!)).toEqual([]);
    } finally {
      other.kill();
    }
  });

  it("decides again after the wait: no npm run when the user updated, rolled back or opted out meanwhile", async () => {
    for (const variant of ["updated-by-hand", "rolled-back", "opted-out"] as const) {
      const { prefix, method, env } = npmInstall();
      const steps: PackageManagerStep[] = [];
      const s = seams(steps, {
        waitForLauncherExit: async () => {
          if (variant === "updated-by-hand")
            writeFileSync(
              path.join(prefix, "lib", "node_modules", "@future-agi", "omega", "package.json"),
              JSON.stringify({ name: "@future-agi/omega", version: "1.4.0" }),
            );
          if (variant === "rolled-back")
            writeFileSync(
              path.join(env["OMEGA_HOME"]!, "update-check.json"),
              JSON.stringify({
                lastCheck: Date.now(),
                skippedVersion: "1.4.0",
                installedBy: "npm",
              }),
            );
          if (variant === "opted-out")
            writeFileSync(
              path.join(env["OMEGA_HOME"]!, "config.json"),
              JSON.stringify({ autoUpdate: false }),
            );
          return true;
        },
      });
      expect(
        await runPackageManagerUpdate({
          args: ["--check", "--background"],
          io: capture(env).io,
          env,
          method,
          seams: s,
        }),
      ).toBe(0);
      expect(steps, variant).toEqual([]);
      expect(readUpdateCheckState(env)?.autoUpdatedTo, variant).toBeUndefined();
    }
  });

  it("does not update when the session outlives the wait, when another update holds the lock, or when npm fails", async () => {
    for (const variant of ["outlived", "locked", "npm-fails"] as const) {
      const { method, env } = npmInstall();
      if (variant === "locked") mkdirSync(autoUpdateLockPath(env), { recursive: true });
      if (variant === "locked")
        writeFileSync(
          path.join(autoUpdateLockPath(env), "owner.json"),
          JSON.stringify({ pid: process.pid, createdAt: Date.now() }),
        );
      const steps: PackageManagerStep[] = [];
      const s = seams(steps, {
        ...(variant === "outlived" ? { waitForLauncherExit: async () => false } : {}),
        ...(variant === "npm-fails"
          ? {
              runStep: (step: PackageManagerStep) => {
                steps.push(step);
                return { status: 1 };
              },
            }
          : {}),
      });
      expect(
        await runPackageManagerUpdate({
          args: ["--check", "--background"],
          io: capture(env).io,
          env,
          method,
          seams: s,
        }),
      ).toBe(0);
      expect(steps.length, variant).toBe(variant === "npm-fails" ? 1 : 0);
      expect(readUpdateCheckState(env), variant).toMatchObject({
        latestVersion: "1.4.0",
        updateAvailable: true,
        installedBy: "npm",
      });
      expect(readUpdateCheckState(env)?.autoUpdatedTo, variant).toBeUndefined();
    }
  });

  it("honours every opt-out, CI, a rolled-back version and an unwritable prefix: notice only", () => {
    const { method } = npmInstall();
    const ok = { platform: "linux" as const, writable: () => true };
    expect(backgroundUpdateRefusal(method, "1.4.0", {}, ok)).toBeUndefined();
    expect(backgroundUpdateRefusal(method, "1.4.0", { OMEGA_NO_AUTO_UPDATE: "1" }, ok)).toBe(
      "automatic updates are turned off",
    );
    expect(backgroundUpdateRefusal(method, "1.4.0", { OMEGA_AUTO_UPDATE: "0" }, ok)).toBe(
      "automatic updates are turned off",
    );
    expect(backgroundUpdateRefusal(method, "1.4.0", { OMEGA_NO_UPDATE_CHECK: "1" }, ok)).toBe(
      "automatic updates are turned off",
    );
    expect(backgroundUpdateRefusal(method, "1.4.0", { OMEGA_OFFLINE: "1" }, ok)).toBe(
      "automatic updates are turned off",
    );
    expect(backgroundUpdateRefusal(method, "1.4.0", { CI: "true" }, ok)).toBe("CI");
    expect(backgroundUpdateRefusal(method, "1.4.0", {}, { ...ok, skippedVersion: "1.4.0" })).toBe(
      "the user rolled back from 1.4.0",
    );
    expect(backgroundUpdateRefusal(method, "1.4.0", {}, { ...ok, writable: () => false })).toBe(
      "the npm prefix is not writable",
    );
    expect(
      backgroundUpdateRefusal(
        { kind: "npm-registry", packageName: "@future-agi/omega", version: "1.0.1" },
        "1.4.0",
        {},
        ok,
      ),
    ).toBe("a project's own copy is the project's");
  });

  it("autoUpdate:false in ~/.omega/config.json keeps the notice and runs nothing", async () => {
    const { method, env } = npmInstall();
    mkdirSync(env["OMEGA_HOME"]!, { recursive: true });
    writeFileSync(
      path.join(env["OMEGA_HOME"]!, "config.json"),
      JSON.stringify({ autoUpdate: false }),
    );
    const steps: PackageManagerStep[] = [];
    expect(
      await runPackageManagerUpdate({
        args: ["--check", "--background"],
        io: capture(env).io,
        env,
        method,
        seams: seams(steps),
      }),
    ).toBe(0);
    expect(steps).toEqual([]);
    expect(cachedUpdateNotice(readUpdateCheckState(env))).toBe(
      "↑ omega 1.4.0 is available — run `omega update`",
    );
  });
});

describe("the chat-launch refresh for package-manager installs", () => {
  const brew: PackageManagerInstall = {
    kind: "homebrew",
    formula: "future-agi/tap/omega",
    version: "1.0.1",
    prefix: "/opt/homebrew",
  };
  const npmGlobal: PackageManagerInstall = {
    kind: "npm-registry",
    packageName: "@future-agi/omega",
    version: "1.0.1",
    prefix: "/usr/local",
  };

  it("starts only for a person at a terminal, never in CI or a script", () => {
    for (const method of [brew, npmGlobal]) {
      for (const [interactive, extra, expected] of [
        [true, {}, 1],
        [false, {}, 0],
        [true, { CI: "1" }, 0],
        [true, { GITHUB_ACTIONS: "true" }, 0],
        [true, { OMEGA_OFFLINE: "1" }, 0],
      ] as const) {
        const env = { OMEGA_HOME: scratch(), ...extra };
        const spawn = vi.fn(
          (
            _command: string,
            _args: readonly string[],
            _options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv },
          ) => ({ unref: () => undefined }),
        );
        maybeShowUpdateNotice(capture(env).io, tmpdir(), env, {
          spawn,
          detectMethod: () => method,
          interactive,
        });
        expect(
          spawn,
          `${method.kind} interactive=${interactive} ${JSON.stringify(extra)}`,
        ).toHaveBeenCalledTimes(expected);
        if (expected === 1)
          expect(spawn.mock.calls[0]![1]).toEqual(
            expect.arrayContaining(["update", "--check", "--background"]),
          );
      }
    }
  });
});
