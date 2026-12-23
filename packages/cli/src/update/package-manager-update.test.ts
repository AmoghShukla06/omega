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
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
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
  waitForLauncherExit,
  otherInstallProcesses,
  othersInGroup,
  othersMayReach,
  runPackageManagerUpdate,
  unclearSessions,
  type PackageManagerInstall,
  type PackageManagerSeams,
  type PackageManagerStep,
} from "./package-manager-update.js";
import { writeNpmInstall } from "./npm-install.test-helper.js";
import { cachedUpdateNotice, readUpdateCheckState } from "./start-notice.js";
import { defaultProbeVersion } from "./staged-install.js";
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
      `if [ "$1" = upgrade ]; then printf '#!/bin/sh\\nif [ "$1" = chat ]; then %s fi\\necho %s\\n' "\${CHAT:-:;}" "$NEW_VERSION" > '${prefix}/bin/omega'; chmod +x '${prefix}/bin/omega'; fi`,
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

  it("does not call an upgrade done when the new version's chat does not load", async () => {
    const { method, env } = brewInstall();
    const out = capture(env);
    const bad = { ...env, CHAT: "echo 'resolveFlag is not a function' >&2; exit 1;" };
    expect(
      await runPackageManagerUpdate({ args: [], io: out.io, env: bad, method, seams: latest }),
    ).toBe(1);
    expect(out.text()).toContain(
      "✗ Homebrew installed omega 1.4.0, but its chat does not start (resolveFlag is not a function).",
    );
    expect(out.text()).toContain("brew reinstall future-agi/tap/omega");
    expect(out.text()).not.toContain("✓");
  });
  it("runs no brew when the disk has no room for the new version", async () => {
    const { root, log, method, env } = brewInstall();
    writeFileSync(path.join(root, "Cellar/omega/1.0.1/libexec/chunk"), "x".repeat(2 ** 20));
    const out = capture(env);
    const seams = { ...latest, freeBytes: () => 0 };
    expect(await runPackageManagerUpdate({ args: [], io: out.io, env, method, seams })).toBe(1);
    expect(brewCalls(log)).toEqual([]);
    expect(out.text()).toMatch(/✗ not updated: it needs about \d+ MB free on the disk that holds /u);
    expect(out.text()).toContain("omega 1.0.1 is still installed; nothing ran.");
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

describe("the launch refresh on a global npm install", () => {
  function npmInstall(): {
    root: string;
    prefix: string;
    method: PackageManagerInstall;
    env: NodeJS.ProcessEnv;
  } {
    const root = scratch();
    const prefix = path.join(root, "prefix");
    writeNpmInstall(prefix, "1.0.1");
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
      publishedSize: async () => undefined,
      runStep: (step, output) => {
        steps.push(step);
        if (step.tool === "npm") writeNpmInstall(step.prefix, "1.4.0");
        if (typeof output === "object") writeFileSync(output.fd, "added 1 package\n");
        return { status: 0 };
      },
      waitForLauncherExit: async () => true,
      otherInstallProcesses: () => [],
      platform: "linux",
      ...overrides,
    };
  }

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
        if (step.tool === "npm") writeNpmInstall(step.prefix, "1.4.0");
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
    const scope = path.join(prefix, "lib", "node_modules", "@future-agi");
    expect(steps).toEqual([
      {
        tool: "npm",
        prefix: expect.stringMatching(/\/\.omega-update-\d+-\w{6}$/u),
        packageName: "@future-agi/omega",
      },
    ]);
    expect(steps.map((step) => step.tool === "npm" && path.dirname(step.prefix))).toEqual([scope]);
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

  it("behind a proxy, does not wait for its own launcher, which waits for it", async () => {
    const { prefix, method, env } = npmInstall();
    const { waitForLauncherExit: _, ...real } = seams([]);
    const markers = path.join(prefix, "lib/node_modules/@future-agi/omega/.omega-sessions");
    mkdirSync(markers);
    // The launcher above this process names the session that started it; that session has ended.
    writeFileSync(path.join(markers, String(process.ppid)), String(2 ** 22 + 1));
    const update = runPackageManagerUpdate({
      args: ["--check", "--background"],
      io: capture(env).io,
      env,
      method,
      seams: real,
    });
    const late = new Promise((resolve) => setTimeout(() => resolve("still waiting"), 3_000));
    expect(await Promise.race([update, late])).toBe(0);
    expect(readUpdateCheckState(env)?.autoUpdatedTo).toBe("1.4.0");
  });

  it("gives up when the process that started it never exits", async () => {
    vi.useFakeTimers();
    try {
      let ended: boolean | undefined;
      void waitForLauncherExit().then((value) => (ended = value));
      await vi.advanceTimersByTimeAsync(11 * 60 * 60 * 1000);
      expect(ended).toBeUndefined();
      await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000);
      expect(ended).toBe(false);
    } finally {
      vi.useRealTimers();
    }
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
    for (const [others, why] of [
      [[4242], "another omega process runs from this install"],
      [undefined, "omega cannot tell whether another omega runs from this install"],
    ] as const) {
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
      expect(readFileSync(path.join(env["OMEGA_HOME"]!, "auto-update.log"), "utf8")).toMatch(
        new RegExp(
          `^\\S+Z omega 1\\.0\\.1 was not updated to 1\\.4\\.0: ${why}\\. omega 1\\.0\\.1 is still installed\\.\\n$`,
          "u",
        ),
      );
      expect(readUpdateCheckState(env)?.updateAvailable, String(others)).toBe(true); // the notice stays
      const byHand = capture(env);
      const seam = seams([], { otherInstallProcesses: () => others });
      expect(await runPackageManagerUpdate({ args: [], io: byHand.io, env, method, seams: seam })).toBe(0);
      expect(byHand.text()).toContain(`  ! ${why}. ${others === undefined ? "If it does, restart" : "Restart"} it afterwards.\n`);
    }
  });

  it("when npm leaves out a package: the background run names it and the way on, `omega update` goes on, then it updates again", async () => {
    const { prefix, method, env } = npmInstall();
    writeNpmInstall(prefix, "1.0.1", { optional: ["playwright"] });
    const release = (version: string): PackageManagerSeams =>
      seams([], {
        fetchLatestVersion: async () => version,
        otherInstallProcesses: () => [],
        runStep: (step) => {
          if (step.tool === "npm")
            writeNpmInstall(step.prefix, version, { optional: ["playwright"], installs: [] });
          return { status: 0 };
        },
      });
    const update = async (args: string[], from: string, to: string): Promise<string> => {
      const out = capture(env);
      const code = await runPackageManagerUpdate({
        args,
        io: out.io,
        env,
        method: { ...method, version: from },
        seams: release(to),
      });
      expect(code, out.text()).toBe(0);
      return out.text();
    };
    const background = ["--check", "--background"];
    const notice =
      "↑ omega 1.4.0 is available, but npm left out playwright — run `omega update` to update without it (the browser tools do not work then)";
    await update(background, "1.0.1", "1.4.0");
    expect(defaultProbeVersion(path.join(prefix, "bin", "omega"), env)).toBe("1.0.1");
    expect(readFileSync(path.join(env["OMEGA_HOME"]!, "auto-update.log"), "utf8")).toMatch(
      / omega 1\.0\.1 was not updated to 1\.4\.0: npm left out playwright, which the installed copy has\. Run `omega update` to update without it: the browser tools do not work then\. omega 1\.0\.1 is still installed\.\n$/u,
    );
    expect(cachedUpdateNotice(readUpdateCheckState(env))).toBe(notice);
    await update(["--check"], "1.0.1", "1.4.0"); // a check that installs nothing does not forget it
    expect(cachedUpdateNotice(readUpdateCheckState(env))).toBe(notice);
    await update(["--check"], "1.0.1", "1.4.1"); // nothing is known about a newer version
    expect(cachedUpdateNotice(readUpdateCheckState(env))).toBe(
      "↑ omega 1.4.1 is available — run `omega update`",
    );
    const text = await update([], "1.0.1", "1.4.0");
    expect(text).toContain("✓ updated omega 1.0.1 → 1.4.0.");
    expect(text).toContain(
      `! npm left out playwright, so the browser tools do not work. When npm can install it again, this puts it back:\n    npm i -g --prefix ${prefix} @future-agi/omega@latest\n`,
    );
    expect(readUpdateCheckState(env)?.missingPackage).toBeUndefined();
    await update(background, "1.4.0", "1.5.0");
    expect(readUpdateCheckState(env)).toMatchObject({ autoUpdatedTo: "1.5.0" });
  });

  it("updates a package folder this account may not write, and names the command that deletes the old one", async (test) => {
    if (process.getuid?.() === 0) test.skip(); // root may write it
    const readOnly = async (args: string[]): Promise<{ text: string; log: string; rm: string }> => {
      const { prefix, method, env } = npmInstall();
      const live = path.join(prefix, "lib/node_modules/@future-agi/omega");
      chmodSync(live, 0o555);
      const out = capture(env);
      const code = await runPackageManagerUpdate({ args, io: out.io, env, method, seams: seams([]) });
      expect(code, out.text()).toBe(0);
      expect(defaultProbeVersion(path.join(prefix, "bin", "omega"), env)).toBe("1.4.0");
      const [left] = readdirSync(path.dirname(live)).filter((name) => name !== "omega");
      chmodSync(path.join(path.dirname(live), left!), 0o755);
      const log = path.join(env["OMEGA_HOME"]!, "auto-update.log");
      return {
        text: out.text(),
        log: existsSync(log) ? readFileSync(log, "utf8") : "",
        rm: `this deletes it:\n    sudo rm -rf ${path.join(path.dirname(live), left!)}\n`,
      };
    };
    const byHand = await readOnly([]);
    expect(byHand.text).toContain("✓ updated omega 1.0.1 → 1.4.0.");
    expect(byHand.text).toContain(byHand.rm);
    const background = await readOnly(["--check", "--background"]);
    expect(background.text).toBe("");
    expect(background.log).toContain("omega 1.0.1 was updated to 1.4.0, but the replaced copy could not be deleted");
    expect(background.log).toContain(background.rm);
  });

  it("reports no success, and names the installed version, when another one was installed while it ran", async () => {
    const attempt = async (args: string[]): Promise<{ code: number; text: string; log: string }> => {
      const { prefix, method, env } = npmInstall();
      const out = capture(env);
      const code = await runPackageManagerUpdate({
        args,
        io: out.io,
        env,
        method,
        seams: seams([], { publishedSize: async () => void writeNpmInstall(prefix, "1.5.0") }),
      });
      expect(defaultProbeVersion(path.join(prefix, "bin", "omega"), env)).toBe("1.5.0");
      expect(readUpdateCheckState(env)?.autoUpdatedTo).toBeUndefined();
      const log = path.join(env["OMEGA_HOME"]!, "auto-update.log");
      return { code, text: out.text(), log: existsSync(log) ? readFileSync(log, "utf8") : "" };
    };
    const byHand = await attempt([]);
    expect(byHand.code).toBe(1);
    expect(byHand.text).toContain(
      "✗ not updated: omega 1.5.0 was installed while this ran.\n    omega 1.5.0 is installed now.\n",
    );
    expect(byHand.text).not.toContain("✓");
    const background = await attempt(["--check", "--background"]);
    expect([background.code, background.text]).toEqual([0, ""]);
    expect(background.log).toMatch(
      / omega 1\.0\.1 was not updated to 1\.4\.0: omega 1\.5\.0 was installed while this ran\. omega 1\.5\.0 is installed now\.\n$/u,
    );
  });

  it("does not say that the old version is still installed while another npm is replacing it", async () => {
    for (const args of [[], ["--check", "--background"]]) {
      const { prefix, method, env } = npmInstall();
      const manifest = path.join(prefix, "lib/node_modules/@future-agi/omega/package.json");
      const out = capture(env);
      await runPackageManagerUpdate({
        args,
        io: out.io,
        env,
        method,
        seams: seams([], { publishedSize: async () => void rmSync(manifest) }),
      });
      const log = path.join(env["OMEGA_HOME"]!, "auto-update.log");
      const said = args.length === 0 ? out.text() : readFileSync(log, "utf8");
      expect(said).toMatch(
        /\/omega was changed while this ran\.\s+no complete omega is installed at this moment, as while an npm runs; check with `omega --version`\.\n$/u,
      );
      expect(said).not.toContain("still installed");
    }
  });

  it("does not replace the package under an omega that was started while npm ran", async () => {
    const { prefix, method, env } = npmInstall();
    const steps: PackageManagerStep[] = [];
    await runPackageManagerUpdate({
      args: ["--check", "--background"],
      io: capture(env).io,
      env,
      method,
      seams: seams(steps, { otherInstallProcesses: () => (steps.length === 0 ? [] : [4242]) }),
    });
    expect(steps.length).toBe(1);
    expect(defaultProbeVersion(path.join(prefix, "bin", "omega"), process.env)).toBe("1.0.1");
    expect(readFileSync(path.join(env["OMEGA_HOME"]!, "auto-update.log"), "utf8")).toMatch(
      /omega 1\.0\.1 was not updated to 1\.4\.0: another omega process runs from this install\. omega 1\.0\.1 is still installed\.\n$/u,
    );
    expect(readUpdateCheckState(env)?.autoUpdatedTo).toBeUndefined();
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

  it("finds a session by the marker its launcher left in the package, when its command line shows no path", () => {
    const { prefix, method } = npmInstall();
    const markers = path.join(prefix, "lib/node_modules/@future-agi/omega/.omega-sessions");
    mkdirSync(markers);
    for (const pid of [process.pid, process.ppid, 2 ** 22 + 1])
      writeFileSync(path.join(markers, String(pid)), "");
    expect(otherInstallProcesses(method)).toEqual([process.ppid]); // not itself, and not a process that is gone
  });
  it("says once at launch that it cannot tell, and by hand names the reason and goes on", async () => {
    const { prefix, method, env } = npmInstall();
    const update = async (args: string[], version = "1.4.0"): Promise<string> => {
      const out = capture(env);
      const code = await runPackageManagerUpdate({
        args,
        io: out.io,
        env,
        method,
        seams: seams([], {
          fetchLatestVersion: async () => version,
          otherInstallProcesses: () => undefined,
        }),
      });
      expect(code, out.text()).toBe(0);
      return out.text();
    };
    const launch = (): string => {
      const out = capture(env);
      maybeShowUpdateNotice(out.io, prefix, env, { spawn: () => ({ unref: () => {} }) });
      return out.text();
    };
    const plain = "↑ omega 1.4.0 is available — run `omega update`";
    const why =
      " (it did not update itself: it cannot tell whether another omega is open, see auto-update.log)\n";
    await update(["--check", "--background"]);
    expect([launch(), launch()]).toEqual([`${plain}${why}`, `${plain}\n`]);
    await update(["--check", "--background"]); // the next day, the same version
    expect(launch()).toBe(`${plain}\n`);
    await update(["--check", "--background"], "1.5.0");
    expect(launch()).toBe(`${plain.replace("1.4.0", "1.5.0")}${why}`);

    const byHand = await update([]);
    expect(byHand).toContain(
      "  ! omega cannot tell whether another omega runs from this install. If it does, restart it afterwards.\n",
    );
    expect(byHand).toContain("✓ updated omega 1.0.1 → 1.4.0.");
    expect(readUpdateCheckState(env)?.sessionsUnclear).toBeUndefined();
  });

  it("finds an omega that may leave no session marker by the folder its title names, and no omega of another install", () => {
    const { root, prefix, method } = npmInstall();
    const live = path.join(prefix, "lib/node_modules/@future-agi/omega");
    const found = (title: string, install = method): readonly number[] | undefined => {
      const table = [[1, "init"], [process.ppid, title]] as const;
      const bundle = otherBundleProcesses(
        path.join(install.prefix!, "lib/node_modules/@future-agi/omega"),
        "linux",
        process.pid,
        table,
      );
      expect(bundle).toEqual(otherInstallProcesses(install, "linux", process.pid, table));
      return bundle;
    };
    expect(found(`omega ${live}`)).toEqual([process.ppid]);
    expect(found(`omega ${live.slice(0, -9)}`)).toEqual([process.ppid]); // cut to the length of its command line
    symlinkSync(prefix, path.join(root, "link"));
    expect(found(`omega ${live}`, { ...method, prefix: path.join(root, "link") })).toEqual([
      process.ppid,
    ]);
    chmodSync(live, 0o555); // whoever may write here or not: these run from another install
    for (const title of ["omega", "omega-launcher", `omega ${root}/other/omega`, `omega ${live}2`, "omega chat"])
      expect(found(title), title).toEqual([]);
    chmodSync(live, 0o755);
    expect(found(`omega ${live}`, { ...method, prefix: path.join(root, "gone") })).toEqual([]);

    // The cut may fall inside a letter that takes several bytes, wherever that is.
    const foreign = path.join(root, "\u65e5\u672c\u8a9e \u{1f600}");
    mkdirSync(path.join(foreign, "lib/node_modules/@future-agi/omega"), { recursive: true });
    const title = Buffer.from(`omega ${foreign}`);
    for (let length = Buffer.byteLength(`omega ${root}/`); length <= title.length; length += 1)
      expect(found(title.toString("utf8", 0, length), { ...method, prefix: foreign }), String(length)).toEqual([process.ppid]);
  });

  it("cannot tell while an omega runs and the session markers cannot be read", (test) => {
    if (process.getuid?.() === 0) test.skip(); // root reads them
    const { prefix, method } = npmInstall();
    const markers = path.join(prefix, "lib/node_modules/@future-agi/omega/.omega-sessions");
    const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], { stdio: "ignore" });
    const pid = sleeper.pid!;
    const others = (title: string, of = pid): readonly number[] | undefined =>
      otherInstallProcesses(method, "linux", process.pid, [[1, "init"], [of, title]]);
    try {
      mkdirSync(markers);
      // Nobody can read or write it, or the other Omega can write but this process cannot see it.
      for (const mode of [0, 0o300]) {
        chmodSync(markers, mode);
        expect([others("omega"), others("omega-launcher"), others("node")]).toEqual([undefined, undefined, []]);
        expect(unclearSessions(path.dirname(markers), "linux", process.pid, [[1, "init"], [pid, "omega"]])).toBe(
          `the permissions of ${markers} hide whether process ${pid}, another omega, runs from this install`,
        );
        // The launcher that waits for this very process is no other session.
        expect([others("omega-launcher", process.ppid), others("omega", process.ppid)]).toEqual([[], undefined]);
      }
      chmodSync(markers, 0o755);
      expect(others("omega")).toEqual([]);
      writeFileSync(path.join(markers, String(pid)), "");
      expect(others("omega")).toEqual([pid]);
    } finally {
      sleeper.kill();
    }
  });

  it("cannot tell when the system hides other accounts' processes, but only in a package they can reach", (test) => {
    if (!othersMayReach(tmpdir())) test.skip(); // a private temporary folder
    const { root, prefix, method } = npmInstall();
    const live = path.join(prefix, "lib/node_modules/@future-agi/omega");
    const mine = [[process.pid, "omega"]] as const; // process 1 is missing
    const others = (): readonly number[] | undefined => otherInstallProcesses(method, "linux", process.pid, mine);
    chmodSync(root, 0o700);
    expect(others()).toEqual([]);
    chmodSync(root, 0o755);
    expect(others()).toBeUndefined();
    expect(unclearSessions(live, "linux", process.pid, mine)).toBe(
      "this system hides the processes of other accounts, so omega cannot tell whether another omega runs from this install",
    );
    expect(otherInstallProcesses(method, "linux", process.pid, [[1, ""], ...mine])).toEqual([]);

    // A home folder with mode 750 is closed to others unless somebody else is in its group.
    chmodSync(root, 0o750);
    const etc = scratch();
    const { gid } = statSync(root);
    const uid = process.getuid!();
    const inGroup = (passwd: string[], group: string[], of = gid): boolean => {
      writeFileSync(path.join(etc, "passwd"), `${passwd.join("\n")}\n`);
      writeFileSync(path.join(etc, "group"), `${group.join("\n")}\n`);
      return othersInGroup(of, etc);
    };
    const me = `me:x:${uid}:${gid}::/:`;
    const mineOnly = `me:x:${gid}:me,root`;
    expect(inGroup([me], [`me:x:${gid}:me,ann`])).toBe(true);
    expect(othersMayReach(live, etc)).toBe(true);
    expect(inGroup([me, `ann:x:${uid + 1}:${gid}::/:`], [mineOnly])).toBe(true);
    expect(inGroup([me, `ann:x:${uid + 1}:${gid + 1}::/:`], [mineOnly, `ann:x:${gid + 1}:`])).toBe(false);
    expect(othersMayReach(live, etc)).toBe(false);
    // A directory service keeps the account or the group: only a group with the account's own number is private.
    for (const [passwd, group] of [[[me], ["another:x:1:"]], [[], [mineOnly]]] as const)
      expect([uid, uid + 1].map((of) => inGroup([...passwd], [...group], of))).toEqual([false, true]);
    expect(othersMayReach(path.join(root, "gone"))).toBe(true);

    // A folder on the way that belongs to another account is open to that account.
    chmodSync(root, 0o700);
    const getuid = process.getuid!;
    process.getuid = () => uid + 1;
    try {
      expect(othersMayReach(live, etc)).toBe(uid !== 0);
    } finally {
      process.getuid = getuid;
    }
  });

  it("updates when another account keeps its session markers to itself and no omega runs", async (test) => {
    if (process.getuid?.() === 0) test.skip(); // root reads them
    const { prefix, method, env } = npmInstall();
    const markers = path.join(prefix, "lib/node_modules/@future-agi/omega/.omega-sessions");
    mkdirSync(markers, { mode: 0 });
    const noOmega = (install: PackageManagerInstall): readonly number[] | undefined =>
      otherInstallProcesses(install, process.platform, process.pid, [[process.pid, "omega"]]);
    expect(noOmega(method)).toEqual([]);
    const steps: PackageManagerStep[] = [];
    await runPackageManagerUpdate({
      args: ["--check", "--background"],
      io: capture(env).io,
      env,
      method,
      seams: seams(steps, { otherInstallProcesses: noOmega }),
    });
    expect(readUpdateCheckState(env)).toMatchObject({ autoUpdatedTo: "1.4.0" });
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

  it("behind a proxy, waits for the process that started its own launcher, and does not count that launcher", async () => {
    const installDir = path.join(npmInstall().root, "bundle");
    const markers = path.join(installDir, ".omega-sessions");
    mkdirSync(markers, { recursive: true });
    const starter = spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], {
      stdio: "ignore",
    });
    const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], {
      stdio: "ignore",
    });
    try {
      // The launcher waiting above this process, and another session's launcher waiting above its own Omega.
      writeFileSync(path.join(markers, String(process.ppid)), String(starter.pid));
      writeFileSync(path.join(markers, String(other.pid)), String(starter.pid));
      expect(otherBundleProcesses(installDir)).toEqual([other.pid]);

      const soon = (): Promise<string> =>
        Promise.race([
          waitForLauncherExit(installDir).then(() => "done"),
          new Promise<string>((resolve) => setTimeout(() => resolve("waiting"), 300)),
        ]);
      expect(await soon()).toBe("waiting");
      const gone = new Promise((resolve) => starter.once("exit", resolve));
      starter.kill();
      await gone;
      expect(await soon()).toBe("done");

      // An empty marker is a running Omega, such as the chat that started this update: it is waited for and counted.
      writeFileSync(path.join(markers, String(process.ppid)), "");
      expect(await soon()).toBe("waiting");
      expect(otherBundleProcesses(installDir)).toContain(process.ppid);
    } finally {
      starter.kill();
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

  it("writes to the log when the npm prefix cannot be written or the session never ends; not for the user's own choice", async () => {
    for (const [overrides, extra, reason] of [
      [{ writable: () => false }, {}, "the npm prefix is not writable"],
      [
        { waitForLauncherExit: async () => false },
        {},
        "the omega session that started this update is still open",
      ],
      [{}, { OMEGA_NO_AUTO_UPDATE: "1" }, undefined],
    ] as const) {
      const { method, env } = npmInstall();
      const steps: PackageManagerStep[] = [];
      await runPackageManagerUpdate({
        args: ["--check", "--background"],
        io: capture(env).io,
        env: { ...env, ...extra },
        method,
        seams: seams(steps, overrides),
      });
      expect(steps).toEqual([]);
      const log = path.join(env["OMEGA_HOME"]!, "auto-update.log");
      expect(existsSync(log) ? readFileSync(log, "utf8").replace(/^\S+ /u, "") : undefined).toBe(
        reason === undefined
          ? undefined
          : `omega 1.0.1 was not updated to 1.4.0: ${reason}. omega 1.0.1 is still installed.\n`,
      );
    }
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

describe("an update that cannot be completed on a global npm install", () => {
  function install(): { prefix: string; method: PackageManagerInstall; env: NodeJS.ProcessEnv } {
    const root = scratch();
    const prefix = path.join(root, "prefix");
    writeNpmInstall(prefix, "1.0.1");
    writeFileSync(path.join(prefix, "lib/node_modules/@future-agi/omega/chunk"), "x".repeat(2 ** 20));
    return {
      prefix,
      method: { kind: "npm-registry", packageName: "@future-agi/omega", version: "1.0.1", prefix },
      env: { OMEGA_HOME: path.join(root, "home"), PATH: process.env["PATH"] },
    };
  }
  const cases: readonly { name: string; chat?: string; seams: PackageManagerSeams; reason: RegExp }[] = [
    {
      name: "a nearly full disk",
      seams: { freeBytes: () => 0 },
      reason: /it needs about \d+ MB free on the disk that holds .*, and 0 MB is free/u,
    },
    {
      name: "a new version whose chat does not load",
      chat: "echo 'resolveFlag is not a function' >&2; exit 1",
      seams: {},
      reason: /the new copy starts, but its chat does not start \(resolveFlag is not a function\)/u,
    },
    {
      name: "a failing npm",
      seams: { runStep: () => ({ status: 228 }) },
      reason: /npm failed \(exit 228\)/u,
    },
  ];
  it.each(cases)("$name: omega update says why, exits 1, and the old command works", async (c) => {
    const { prefix, method, env } = install();
    const out = capture(env);
    const code = await runPackageManagerUpdate({ args: ["--yes"], io: out.io, env, method, seams: seamsOf(c) });
    expect(code).toBe(1);
    expect(out.text()).toMatch(new RegExp(`✗ not updated: ${c.reason.source}\\.\\n`, "u"));
    expect(out.text()).toContain("omega 1.0.1 is still installed; nothing about it changed.");
    expect(out.text()).not.toContain("✓");
    expect(defaultProbeVersion(path.join(prefix, "bin", "omega"), env)).toBe("1.0.1");
  });
  it.each(cases)("$name: the background update writes why to auto-update.log", async (c) => {
    const { prefix, method, env } = install();
    const out = capture(env);
    const code = await runPackageManagerUpdate({
      args: ["--check", "--background"],
      io: out.io,
      env,
      method,
      seams: { ...seamsOf(c), waitForLauncherExit: async () => true, otherInstallProcesses: () => [] },
    });
    expect([code, out.text()]).toEqual([0, ""]);
    expect(readFileSync(path.join(env["OMEGA_HOME"]!, "auto-update.log"), "utf8")).toMatch(
      new RegExp(`^\\S+Z omega 1\\.0\\.1 was not updated to 1\\.4\\.0: ${c.reason.source}\\. omega 1\\.0\\.1 is still installed\\.\\n$`, "u"),
    );
    expect(readUpdateCheckState(env)).toMatchObject({ updateAvailable: true }); // the notice stays
    expect(readUpdateCheckState(env)?.autoUpdatedTo).toBeUndefined();
    expect(defaultProbeVersion(path.join(prefix, "bin", "omega"), env)).toBe("1.0.1");
  });
  function seamsOf(c: (typeof cases)[number]): PackageManagerSeams {
    return {
      fetchLatestVersion: async () => "1.4.0",
      publishedSize: async () => undefined,
      platform: "linux",
      runStep: (step) => {
        if (step.tool === "npm")
          writeNpmInstall(step.prefix, "1.4.0", c.chat === undefined ? {} : { chat: c.chat });
        return { status: 0 };
      },
      ...c.seams,
    };
  }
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
