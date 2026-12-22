/**
 * Focused tests for automatic background bundle self-updates, GitHub Releases SHA256SUMS.txt
 * update resolution, opt-outs (OMEGA_NO_UPDATE_CHECK / OMEGA_NO_AUTO_UPDATE / OMEGA_AUTO_UPDATE=0),
 * concurrency lock safety, and 1-command rollback preservation after an automatic swap.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  autoUpdateLockPath,
  autoUpdateOffReason,
  isAutoUpdateDisabled,
  isAutoUpdateExplicitlyEnabled,
  readAutoUpdateConfig,
  withAutoUpdateLock
} from "./auto-update.js";
import {
  githubChecksumsUrl,
  githubDownloadBaseUrl,
  isGitHubReleasesSource,
  parseGitHubChecksumsManifest
} from "./github-release-source.js";
import { bundleAutoUpdatedNoticeFor, cachedUpdateNotice, persistUpdateCheckState, readUpdateCheckState } from "./start-notice.js";
import { checkBundleUpdate } from "./bundle-update.js";
import { maybeShowUpdateNotice, runUpdateCommand } from "./update-command.js";

const roots: string[] = [];

function scratch(prefix: string): string {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  roots.push(root);
  return root;
}

afterEach(() => {
  vi.unstubAllGlobals();
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function captureIo(env: NodeJS.ProcessEnv): { io: { env: NodeJS.ProcessEnv; stdout: { write(value: string): boolean } }; text: () => string } {
  let out = "";
  return {
    io: { env, stdout: { write: (value: string) => { out += value; return true; } } },
    text: () => out
  };
}

const noRunningBundleSessions = {
  waitForLauncherExit: async () => true,
  otherBundleProcesses: () => []
};

function versionOf(dir: string): string | undefined {
  try {
    return (JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")) as { version?: string }).version;
  } catch {
    return undefined;
  }
}

function writeBundle(dir: string, version: string, opts: { readonly helper?: boolean } = {}): void {
  mkdirSync(path.join(dir, "chunks"), { recursive: true });
  writeFileSync(path.join(dir, "package.json"), `${JSON.stringify({ name: "@omega/cli", version, type: "module", bin: { omega: "./omega-launch.cjs" } })}\n`);
  writeFileSync(path.join(dir, "omega-launch.cjs"), `process.stdout.write(${JSON.stringify(`${version}\n`)});\n`);
  chmodSync(path.join(dir, "omega-launch.cjs"), 0o755);
  writeFileSync(path.join(dir, "omega.mjs"), "export {};\n");
  writeFileSync(path.join(dir, "held-name-guard.cjs"), "module.exports = {};\n");
  writeFileSync(path.join(dir, "chunks", `build-${version}.mjs`), "export {};\n");
  if (opts.helper !== false) {
    writeFileSync(path.join(dir, "apply-bundle-swap.sh"), "#!/bin/sh\n");
    chmodSync(path.join(dir, "apply-bundle-swap.sh"), 0o755);
  }
}

function installShBundle(version: string, opts: { readonly base?: string; readonly channel?: string } = {}): {
  root: string;
  installDir: string;
  pkgDir: string;
  keptDir: string;
  entry: string;
} {
  const root = scratch("omega-auto-update-bundle-");
  const installDir = path.join(root, "share", "omega");
  const pkgDir = path.join(installDir, "node_modules", "@omega", "cli");
  writeBundle(pkgDir, version, { helper: false });
  mkdirSync(path.join(installDir, "node_modules", ".bin"), { recursive: true });
  symlinkSync("../@omega/cli/omega-launch.cjs", path.join(installDir, "node_modules", ".bin", "omega"));
  writeFileSync(
    path.join(installDir, ".omega-install-owner"),
    `omega-cli-install-owner-v1\nid=remote.1.2\ninstall=${installDir}\ncommand=${root}/bin/omega\ntarget=${installDir}/node_modules/.bin/omega\n`
  );
  if (opts.base !== undefined) {
    writeFileSync(
      path.join(installDir, ".omega-release-source"),
      `omega-release-source-v1\nbase=${opts.base}\nchannel=${opts.channel ?? "stable"}\n`
    );
  }
  return {
    root,
    installDir,
    pkgDir,
    keptDir: path.join(installDir, "node_modules", "@omega", ".cli.previous"),
    entry: path.join(pkgDir, "omega.mjs")
  };
}

function bundleTarball(root: string, version: string): Uint8Array<ArrayBuffer> {
  const stage = mkdtempSync(path.join(root, "release-"));
  writeBundle(path.join(stage, "package"), version);
  const file = path.join(stage, `omega-cli-${version}.tar.gz`);
  execFileSync("tar", ["-czf", file, "-C", stage, "package"], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
  return new Uint8Array(readFileSync(file));
}

function serverFetch(version: string, bytes: Uint8Array<ArrayBuffer>, opts: { readonly badSha?: boolean } = {}): typeof fetch {
  const sha256 = opts.badSha ? "0".repeat(64) : createHash("sha256").update(bytes).digest("hex");
  const url = `https://r.example/stable/omega-cli-${version}.tgz`;
  return (async (input: string | URL | Request) => {
    const href = String(input);
    if (href === "https://r.example/stable/latest.json") {
      return new Response(JSON.stringify({ version, url, sha256 }), { status: 200 });
    }
    if (href === url) {
      return new Response(bytes, { status: 200 });
    }
    return new Response("", { status: 404 });
  }) as unknown as typeof fetch;
}

function githubFetch(version: string, bytes: Uint8Array<ArrayBuffer>, opts: { readonly badSha?: boolean } = {}): typeof fetch {
  const sha256 = opts.badSha ? "0".repeat(64) : createHash("sha256").update(bytes).digest("hex");
  const base = "https://github.com/future-agi/omega/releases/latest/download";
  const asset = `omega-cli-${version}.tar.gz`;
  const checksums = `${"1".repeat(64)}  omega-vscode-${version}.tar.gz\n${sha256}  ${asset}\n`;
  return (async (input: string | URL | Request) => {
    const href = String(input);
    if (href === `${base}/SHA256SUMS.txt`) {
      return new Response(checksums, { status: 200 });
    }
    if (href === `${base}/${asset}`) {
      return new Response(bytes, { status: 200 });
    }
    return new Response("", { status: 404 });
  }) as unknown as typeof fetch;
}

async function asEntry<T>(entry: string, body: () => Promise<T>): Promise<T> {
  const argv = [...process.argv];
  process.argv[1] = entry;
  try {
    return await body();
  } finally {
    process.argv.splice(0, process.argv.length, ...argv);
  }
}

describe("auto-update opt-out & config rules (pure)", () => {
  it("disables auto-update on OMEGA_NO_UPDATE_CHECK, OMEGA_NO_AUTO_UPDATE=1, OMEGA_AUTO_UPDATE=0, OMEGA_OFFLINE=1, and config autoUpdate:false", () => {
    expect(isAutoUpdateDisabled({})).toBe(false);
    expect(isAutoUpdateDisabled({ OMEGA_NO_UPDATE_CHECK: "1" })).toBe(true);
    expect(isAutoUpdateDisabled({ OMEGA_NO_AUTO_UPDATE: "1" })).toBe(true);
    expect(isAutoUpdateDisabled({ OMEGA_NO_AUTO_UPDATE: "true" })).toBe(true);
    expect(isAutoUpdateDisabled({ OMEGA_AUTO_UPDATE: "0" })).toBe(true);
    expect(isAutoUpdateDisabled({ OMEGA_AUTO_UPDATE: "false" })).toBe(true);
    expect(isAutoUpdateDisabled({ OMEGA_AUTO_UPDATE: "off" })).toBe(true);
    expect(isAutoUpdateDisabled({ OMEGA_OFFLINE: "1" })).toBe(true);
    expect(isAutoUpdateDisabled({}, { autoUpdate: false })).toBe(true);
    expect(isAutoUpdateDisabled({ OMEGA_NO_AUTO_UPDATE: "0" })).toBe(false);
    expect(isAutoUpdateDisabled({ OMEGA_AUTO_UPDATE: "1" }, { autoUpdate: false })).toBe(false);
  });

  it("counts a value it does not know as off, and names the setting that turned updates off", () => {
    for (const value of ["disabled", "never", "none", "2", "enable"]) {
      expect(isAutoUpdateDisabled({ OMEGA_AUTO_UPDATE: value }), value).toBe(true);
      expect(isAutoUpdateDisabled({ OMEGA_AUTO_UPDATE: value }, { autoUpdate: true }), value).toBe(true);
      expect(autoUpdateOffReason({ OMEGA_AUTO_UPDATE: value })).toContain("OMEGA_AUTO_UPDATE has a value Omega does not know");
    }
    for (const value of ["", "  ", "1", "ON", "yes"]) expect(isAutoUpdateDisabled({ OMEGA_AUTO_UPDATE: value }), value).toBe(false);
    expect(autoUpdateOffReason({})).toBeUndefined();
    expect(autoUpdateOffReason({ OMEGA_AUTO_UPDATE: "off" })).toBe("OMEGA_AUTO_UPDATE turns them off");
    expect(autoUpdateOffReason({ OMEGA_OFFLINE: "1", OMEGA_AUTO_UPDATE: "never" })).toContain("OMEGA_OFFLINE");
    const home = scratch("omega-auto-cfg-unknown-");
    for (const [value, off] of [["false", true], ["off", true], [0, true], [null, false], [true, false]] as const) {
      writeFileSync(path.join(home, "config.json"), JSON.stringify({ autoUpdate: value }));
      expect(isAutoUpdateDisabled({}, readAutoUpdateConfig({ OMEGA_HOME: home })), String(value)).toBe(off);
    }
    writeFileSync(path.join(home, "config.json"), JSON.stringify({ autoUpdate: "false" }));
    expect(autoUpdateOffReason({}, readAutoUpdateConfig({ OMEGA_HOME: home }))).toContain('"autoUpdate" in config.json has a value Omega does not know');
  });

  it("leaves the install alone under OMEGA_AUTO_UPDATE=disabled, on --auto and on the launch refresh, and `omega update --check` says why", async () => {
    const bundle = installShBundle("0.1.0");
    const bytes = bundleTarball(bundle.root, "0.2.0");
    const applySwap = vi.fn(async () => undefined);
    const env = { OMEGA_HOME: scratch("omega-auto-home-"), OMEGA_RELEASE_BASE_URL: "https://r.example", OMEGA_AUTO_UPDATE: "disabled" };
    const seams = { installDir: bundle.pkgDir, bundleSeams: { fetchImpl: serverFetch("0.2.0", bytes), applySwap }, ...noRunningBundleSessions };
    const method = { kind: "npm-bundle", version: "0.1.0" } as const;
    const auto = captureIo(env);
    expect(await runUpdateCommand(["--auto"], auto.io, method, seams)).toBe(0);
    expect(auto.text()).toContain("automatic updates are disabled: OMEGA_AUTO_UPDATE has a value Omega does not know");
    expect(await runUpdateCommand(["--check", "--background"], captureIo(env).io, method, seams)).toBe(0);
    const check = captureIo(env);
    expect(await runUpdateCommand(["--check"], check.io, method, seams)).toBe(0);
    expect(check.text()).toContain("automatic updates are off: OMEGA_AUTO_UPDATE has a value Omega does not know");
    expect(check.text()).toContain("omega 0.2.0 is available");
    expect(applySwap).not.toHaveBeenCalled();
    // The same run with the switch unset does swap, so the refusals above come from it.
    const on = { ...env, OMEGA_AUTO_UPDATE: undefined };
    expect(await runUpdateCommand(["--auto"], captureIo(on).io, method, seams)).toBe(0);
    expect(applySwap).toHaveBeenCalledTimes(1);
  });

  it("detects explicit opt-in via OMEGA_AUTO_UPDATE=1 or config autoUpdate:true while still honoring opt-outs", () => {
    expect(isAutoUpdateExplicitlyEnabled({})).toBe(false);
    expect(isAutoUpdateExplicitlyEnabled({ OMEGA_AUTO_UPDATE: "1" })).toBe(true);
    expect(isAutoUpdateExplicitlyEnabled({}, { autoUpdate: true })).toBe(true);
    expect(isAutoUpdateExplicitlyEnabled({ OMEGA_AUTO_UPDATE: "1", OMEGA_NO_AUTO_UPDATE: "1" })).toBe(false);
    expect(isAutoUpdateExplicitlyEnabled({ OMEGA_AUTO_UPDATE: "1", OMEGA_NO_UPDATE_CHECK: "1" })).toBe(false);
  });

  it("reads autoUpdate from ~/.omega/config.json fail-soft", () => {
    const home = scratch("omega-auto-cfg-");
    expect(readAutoUpdateConfig({ OMEGA_HOME: home })).toEqual({});
    writeFileSync(path.join(home, "config.json"), JSON.stringify({ autoUpdate: false }));
    expect(readAutoUpdateConfig({ OMEGA_HOME: home })).toEqual({ autoUpdate: false });
    writeFileSync(path.join(home, "config.json"), "{bad");
    expect(readAutoUpdateConfig({ OMEGA_HOME: home })).toEqual({});
  });
});

describe("GitHub Releases SHA256SUMS.txt source adapter (pure + checkBundleUpdate)", () => {
  it("recognizes github channel or github.com/<owner>/<repo>/releases base URLs", () => {
    expect(isGitHubReleasesSource("https://github.com/future-agi/omega/releases", "github")).toBe(true);
    expect(isGitHubReleasesSource("http://127.0.0.1:4123/future-agi/omega/releases", "github")).toBe(true);
    expect(isGitHubReleasesSource("https://github.com/future-agi/omega/releases", "stable")).toBe(true);
    expect(isGitHubReleasesSource("https://releases.futureagi.com", "stable")).toBe(false);
    expect(isGitHubReleasesSource("", "github")).toBe(false);
  });

  it("builds latest and pinned SHA256SUMS.txt URLs and parses omega-cli tarballs into LatestManifest", () => {
    expect(githubChecksumsUrl("https://github.com/future-agi/omega/releases")).toBe(
      "https://github.com/future-agi/omega/releases/latest/download/SHA256SUMS.txt"
    );
    expect(githubChecksumsUrl("https://github.com/future-agi/omega/releases/", "v1.0.1")).toBe(
      "https://github.com/future-agi/omega/releases/download/v1.0.1/SHA256SUMS.txt"
    );
    const sha = "a".repeat(64);
    const parsed = parseGitHubChecksumsManifest(
      `# checksums\n${"b".repeat(64)}  omega-vscode-1.0.1.tar.gz\n${sha}  *omega-cli-1.0.1.tar.gz\n`,
      githubDownloadBaseUrl("https://github.com/future-agi/omega/releases")
    );
    expect(parsed).toEqual({
      ok: true,
      manifest: {
        version: "1.0.1",
        url: "https://github.com/future-agi/omega/releases/latest/download/omega-cli-1.0.1.tar.gz",
        sha256: sha
      }
    });
    expect(parseGitHubChecksumsManifest(`${sha}  omega-vscode-1.0.1.tar.gz\n`, "https://github.com/future-agi/omega/releases/latest/download")).toMatchObject({
      ok: false
    });
  });

  it("checkBundleUpdate probes SHA256SUMS.txt for GitHub Releases sources", async () => {
    const sha = "c".repeat(64);
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      expect(String(url)).toBe("https://github.com/future-agi/omega/releases/latest/download/SHA256SUMS.txt");
      return new Response(`${sha}  omega-cli-1.2.0.tar.gz\n`, { status: 200 });
    }) as unknown as typeof fetch;
    const result = await checkBundleUpdate({
      currentVersion: "1.0.0",
      env: { OMEGA_RELEASE_BASE_URL: "https://github.com/future-agi/omega/releases", OMEGA_RELEASE_CHANNEL: "github" },
      seams: { fetchImpl, nodeMajor: 22 }
    });
    expect(result.kind).toBe("checked");
    if (result.kind === "checked") {
      expect(result.remoteVersion).toBe("1.2.0");
      expect(result.plan.kind).toBe("update-available");
    }
  });
});

describe("automatic background self-update, rollback, lock, and opt-outs (real apply-bundle-swap.sh)", { timeout: 60_000 }, () => {
  it("`omega update --auto --background` silently swaps a verified bundle, records notice state, and `omega update rollback` reverts in 1 command", async () => {
    const bundle = installShBundle("0.1.0", { base: "https://r.example", channel: "stable" });
    const env = { OMEGA_HOME: scratch("omega-auto-home-") };
    vi.stubGlobal("fetch", serverFetch("0.2.0", bundleTarball(bundle.root, "0.2.0")));

    await asEntry(bundle.entry, async () => {
      const bg = captureIo(env);
      const code = await runUpdateCommand(["--auto", "--background"], bg.io, { kind: "npm-bundle", version: "0.1.0" }, noRunningBundleSessions);
      expect(code).toBe(0);
      expect(bg.text()).toBe("");
      expect(versionOf(bundle.pkgDir)).toBe("0.2.0");
      expect(versionOf(bundle.keptDir)).toBe("0.1.0");

      const state = readUpdateCheckState(env);
      expect(state).toMatchObject({ latestVersion: "0.2.0", updateAvailable: false, autoUpdatedFrom: "0.1.0", autoUpdatedTo: "0.2.0" });
      expect(bundleAutoUpdatedNoticeFor(state?.autoUpdatedFrom, state?.autoUpdatedTo, state?.updateAvailable)).toContain(
        "✓ omega auto-updated 0.1.0 → 0.2.0 (`omega update rollback` to revert)"
      );
      expect(cachedUpdateNotice(state)).toContain("✓ omega auto-updated 0.1.0 → 0.2.0");

      // Next startup prints the cached confirmation without spawning another refresh inside the 24h window.
      const noticeOut = captureIo(env);
      const spawnSpy = vi.fn(() => ({ unref: () => undefined }));
      maybeShowUpdateNotice(noticeOut.io, tmpdir(), env, { spawn: spawnSpy, detectMethod: () => ({ kind: "npm-bundle", version: "0.2.0" }) });
      expect(noticeOut.text()).toContain("✓ omega auto-updated 0.1.0 → 0.2.0");
      expect(spawnSpy).not.toHaveBeenCalled();

      // 1-command rollback cleanly restores 0.1.0.
      const rb = captureIo(env);
      const rbCode = await runUpdateCommand(
        ["rollback"],
        rb.io,
        { kind: "npm-bundle", version: "0.2.0" },
        { installAnchor: pathToFileURL(bundle.entry).href }
      );
      expect(rbCode, rb.text()).toBe(0);
      expect(rb.text()).toContain("rolled back omega 0.2.0 → 0.1.0");
      expect(versionOf(bundle.pkgDir)).toBe("0.1.0");
      expect(versionOf(bundle.keptDir)).toBe("0.2.0");
    });
  });

  it("`omega update --check` says the update installs by itself exactly when the background update would install it", async () => {
    const bytes = bundleTarball(scratch("omega-auto-hint-"), "0.2.0");
    const server = { OMEGA_RELEASE_BASE_URL: "https://r.example" };
    const cases: readonly [string, { readonly env: NodeJS.ProcessEnv; readonly recorded?: boolean; readonly skipped?: string; readonly owned?: false }, boolean][] = [
      ["a server the user named", { env: server }, true],
      ["updates turned off", { env: { ...server, OMEGA_NO_AUTO_UPDATE: "1" } }, false],
      ["only the server the installer recorded", { env: {}, recorded: true }, false],
      ["the recorded server and an opt-in", { env: { OMEGA_AUTO_UPDATE: "1" }, recorded: true }, true],
      ["the version a rollback left", { env: server, skipped: "0.2.0" }, false],
      ["a copy install.sh does not own", { env: server, owned: false }, false]
    ];
    for (const [label, options, promised] of cases) {
      const bundle = installShBundle("0.1.0", options.recorded === true ? { base: "https://r.example" } : {});
      if (options.owned === false) rmSync(path.join(bundle.installDir, ".omega-install-owner"));
      const env = { OMEGA_HOME: scratch("omega-auto-hint-home-"), ...options.env };
      if (options.skipped !== undefined) persistUpdateCheckState({ skippedVersion: options.skipped }, env);
      vi.stubGlobal("fetch", serverFetch("0.2.0", bytes));
      const method = { kind: "npm-bundle", version: "0.1.0" } as const;
      await asEntry(bundle.entry, async () => {
        const spawned: (readonly string[])[] = [];
        maybeShowUpdateNotice(captureIo(env).io, tmpdir(), env, { spawn: (_command, args) => { spawned.push(args.slice(args.indexOf("update") + 1)); return { unref: () => undefined }; }, detectMethod: () => method });
        const check = captureIo(env);
        expect(await runUpdateCommand(["--check"], check.io, method), label).toBe(0);
        expect(check.text(), label).toContain("omega 0.2.0 is available");
        expect(check.text().includes("omega installs it by itself after an `omega chat` session closes"), label).toBe(promised);
        // The promise is the truth: run what the launch started and see whether the install changed.
        for (const args of spawned) await runUpdateCommand(args, captureIo(env).io, method, noRunningBundleSessions);
        expect(versionOf(bundle.pkgDir), label).toBe(promised ? "0.2.0" : "0.1.0");
      });
    }
  });

  it("after a rollback, a check in between (one that works or one that fails) does not let the background update bring the version back", async () => {
    const bundle = installShBundle("0.1.0");
    const env = { OMEGA_HOME: scratch("omega-auto-skip-home-"), OMEGA_RELEASE_BASE_URL: "https://r.example" };
    const method = { kind: "npm-bundle", version: "0.1.0" } as const;
    persistUpdateCheckState({ latestVersion: "0.2.0", updateAvailable: true, skippedVersion: "0.2.0" }, env); // what `omega update rollback` writes
    const failing = (async () => new Response("", { status: 500 })) as unknown as typeof fetch;
    for (const fetchImpl of [serverFetch("0.2.0", bundleTarball(bundle.root, "0.2.0")), failing]) {
      vi.stubGlobal("fetch", fetchImpl);
      await runUpdateCommand(["--check"], captureIo(env).io, method, { installDir: bundle.pkgDir });
      expect(readUpdateCheckState(env)?.skippedVersion).toBe("0.2.0");
    }
    vi.stubGlobal("fetch", serverFetch("0.2.0", bundleTarball(bundle.root, "0.2.0")));
    expect(await runUpdateCommand(["--check", "--background"], captureIo(env).io, method, { installDir: bundle.pkgDir, ...noRunningBundleSessions })).toBe(0);
    expect(versionOf(bundle.pkgDir)).toBe("0.1.0");
  });

  it("`omega update --auto --background` works end-to-end against GitHub Releases SHA256SUMS.txt and preserves rollback", async () => {
    const bundle = installShBundle("1.0.0", { base: "https://github.com/future-agi/omega/releases", channel: "github" });
    const env = { OMEGA_HOME: scratch("omega-auto-gh-home-") };
    vi.stubGlobal("fetch", githubFetch("1.1.0", bundleTarball(bundle.root, "1.1.0")));

    await asEntry(bundle.entry, async () => {
      const bg = captureIo(env);
      const code = await runUpdateCommand(["--auto", "--background"], bg.io, { kind: "npm-bundle", version: "1.0.0" }, noRunningBundleSessions);
      expect(code).toBe(0);
      expect(bg.text()).toBe("");
      expect(versionOf(bundle.pkgDir)).toBe("1.1.0");
      expect(versionOf(bundle.keptDir)).toBe("1.0.0");

      const rb = captureIo(env);
      expect(
        await runUpdateCommand(["rollback"], rb.io, { kind: "npm-bundle", version: "1.1.0" }, { installAnchor: pathToFileURL(bundle.entry).href })
      ).toBe(0);
      expect(versionOf(bundle.pkgDir)).toBe("1.0.0");
    });
  });

  it("SHA-256 mismatch in background auto-update fails silently (exit 0, no output) and leaves the install untouched", async () => {
    const bundle = installShBundle("0.1.0", { base: "https://r.example", channel: "stable" });
    const env = { OMEGA_HOME: scratch("omega-auto-badsha-home-") };
    vi.stubGlobal("fetch", serverFetch("0.2.0", bundleTarball(bundle.root, "0.2.0"), { badSha: true }));

    await asEntry(bundle.entry, async () => {
      const bg = captureIo(env);
      const code = await runUpdateCommand(["--auto", "--background"], bg.io, { kind: "npm-bundle", version: "0.1.0" }, noRunningBundleSessions);
      expect(code).toBe(0);
      expect(bg.text()).toBe("");
      expect(versionOf(bundle.pkgDir)).toBe("0.1.0");
      expect(existsSync(bundle.keptDir)).toBe(false);
    });
  });

  it("OMEGA_NO_AUTO_UPDATE=1 and OMEGA_AUTO_UPDATE=0 prevent automatic swap while keeping --check --background read-only", async () => {
    const bundle = installShBundle("0.1.0");
    const tarball = bundleTarball(bundle.root, "0.2.0");

    for (const optOut of [{ OMEGA_NO_AUTO_UPDATE: "1" }, { OMEGA_AUTO_UPDATE: "0" }] as const) {
      const home = scratch("omega-auto-optout-home-");
      const env = { OMEGA_HOME: home, OMEGA_RELEASE_BASE_URL: "https://r.example", ...optOut };
      const fetchSpy = vi.fn(serverFetch("0.2.0", tarball));
      vi.stubGlobal("fetch", fetchSpy as unknown as typeof fetch);

      await asEntry(bundle.entry, async () => {
        // Explicit --auto --background makes ZERO network requests and swaps nothing.
        const autoOut = captureIo(env);
        expect(await runUpdateCommand(["--auto", "--background"], autoOut.io, { kind: "npm-bundle", version: "0.1.0" }, noRunningBundleSessions)).toBe(0);
        expect(autoOut.text()).toBe("");
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(versionOf(bundle.pkgDir)).toBe("0.1.0");

        // Detached --check --background stays strictly read-only: fetches latest.json only (no tarball) and updates notice cache.
        const checkOut = captureIo(env);
        expect(await runUpdateCommand(["--check", "--background"], checkOut.io, { kind: "npm-bundle", version: "0.1.0" }, noRunningBundleSessions)).toBe(0);
        expect(checkOut.text()).toBe("");
        expect(fetchSpy).toHaveBeenCalledTimes(1);
        expect(versionOf(bundle.pkgDir)).toBe("0.1.0");
        expect(readUpdateCheckState(env)).toMatchObject({ latestVersion: "0.2.0", updateAvailable: true });
      });
    }
  });

  it("`--check --background` auto-updates an owned bundle when OMEGA_RELEASE_BASE_URL is configured and auto-update is not opted out", async () => {
    const bundle = installShBundle("0.1.0");
    const env = { OMEGA_HOME: scratch("omega-auto-bgcheck-home-"), OMEGA_RELEASE_BASE_URL: "https://r.example" };
    vi.stubGlobal("fetch", serverFetch("0.2.0", bundleTarball(bundle.root, "0.2.0")));

    await asEntry(bundle.entry, async () => {
      const out = captureIo(env);
      expect(await runUpdateCommand(["--check", "--background"], out.io, { kind: "npm-bundle", version: "0.1.0" }, noRunningBundleSessions)).toBe(0);
      expect(out.text()).toBe("");
      expect(versionOf(bundle.pkgDir)).toBe("0.2.0");
      expect(versionOf(bundle.keptDir)).toBe("0.1.0");
    });
  });

  it("does not download or swap while the launching chat or another bundle session is alive", async () => {
    const bundle = installShBundle("0.1.0");
    const env = { OMEGA_HOME: scratch("omega-auto-drain-home-"), OMEGA_RELEASE_BASE_URL: "https://r.example" };
    const fetchSpy = vi.fn(serverFetch("0.2.0", bundleTarball(bundle.root, "0.2.0")));
    vi.stubGlobal("fetch", fetchSpy as unknown as typeof fetch);

    await asEntry(bundle.entry, async () => {
      expect(
        await runUpdateCommand(
          ["--auto", "--background"],
          captureIo(env).io,
          { kind: "npm-bundle", version: "0.1.0" },
          { waitForLauncherExit: async () => false, otherBundleProcesses: () => [] }
        )
      ).toBe(0);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(versionOf(bundle.pkgDir)).toBe("0.1.0");

      expect(
        await runUpdateCommand(
          ["--auto", "--background"],
          captureIo(env).io,
          { kind: "npm-bundle", version: "0.1.0" },
          { ...noRunningBundleSessions, otherBundleProcesses: () => [4242] }
        )
      ).toBe(0);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(versionOf(bundle.pkgDir)).toBe("0.1.0");
    });
  });

  it("two `omega update --yes` at once: one updates, the other says so and changes nothing, and rollback still has the old version", async () => {
    const bundle = installShBundle("0.1.0");
    const env = { OMEGA_HOME: scratch("omega-two-updates-home-"), OMEGA_RELEASE_BASE_URL: "https://r.example" };
    vi.stubGlobal("fetch", serverFetch("0.2.0", bundleTarball(bundle.root, "0.2.0")));
    const method = { kind: "npm-bundle", version: "0.1.0" } as const;
    await asEntry(bundle.entry, async () => {
      const windows = [captureIo(env), captureIo(env)];
      const codes = await Promise.all(windows.map((window) => runUpdateCommand(["--yes"], window.io, method)));
      expect([...codes].sort()).toEqual([0, 1]);
      const [won, lost] = codes[0] === 0 ? [windows[0]!, windows[1]!] : [windows[1]!, windows[0]!];
      expect(won.text()).toContain("updated omega 0.1.0 → 0.2.0");
      expect(lost.text()).toContain(`another omega update is running (${autoUpdateLockPath(env)}); nothing was changed`);
      expect([versionOf(bundle.pkgDir), versionOf(bundle.keptDir)]).toEqual(["0.2.0", "0.1.0"]);
      expect(existsSync(autoUpdateLockPath(env))).toBe(false);
    });
  });

  it("a window opened before another one updated does not install the same version again over the kept copy, on --yes or in the background", async () => {
    const bundle = installShBundle("0.2.0");
    writeBundle(bundle.keptDir, "0.1.0");
    const env = { OMEGA_HOME: scratch("omega-late-update-home-"), OMEGA_RELEASE_BASE_URL: "https://r.example" };
    vi.stubGlobal("fetch", serverFetch("0.2.0", bundleTarball(bundle.root, "0.2.0")));
    const started = { kind: "npm-bundle", version: "0.1.0" } as const; // the version this process was started from
    await asEntry(bundle.entry, async () => {
      const yes = captureIo(env);
      expect(await runUpdateCommand(["--yes"], yes.io, started)).toBe(0);
      expect(yes.text()).toContain("already up to date (omega 0.2.0)");
      expect(await runUpdateCommand(["--check", "--background"], captureIo(env).io, started, noRunningBundleSessions)).toBe(0);
      expect([versionOf(bundle.pkgDir), versionOf(bundle.keptDir)]).toEqual(["0.2.0", "0.1.0"]);
    });
  });

  it("`omega update rollback` waits its turn: with an update running it changes nothing, exit 1", async () => {
    const bundle = installShBundle("0.2.0");
    writeBundle(bundle.keptDir, "0.1.0");
    const env = { OMEGA_HOME: scratch("omega-rollback-lock-home-") };
    const seams = { installDir: bundle.pkgDir, installAnchor: pathToFileURL(bundle.entry).href };
    const method = { kind: "npm-bundle", version: "0.2.0" } as const;
    const blocked = captureIo(env);
    const held = await withAutoUpdateLock(env, () => runUpdateCommand(["rollback"], blocked.io, method, seams));
    expect(held).toEqual({ acquired: true, value: 1 });
    expect(blocked.text()).toContain("another omega update is running");
    expect(versionOf(bundle.pkgDir)).toBe("0.2.0");
    expect(await runUpdateCommand(["rollback"], captureIo(env).io, method, seams)).toBe(0);
    expect(versionOf(bundle.pkgDir)).toBe("0.1.0");
  });

  it("an OMEGA_HOME where no lock can be made does not stop an update the user asked for", async () => {
    const bundle = installShBundle("0.1.0");
    const home = path.join(scratch("omega-no-lock-home-"), "a-file");
    writeFileSync(home, "not a directory\n");
    const env = { OMEGA_HOME: home, OMEGA_RELEASE_BASE_URL: "https://r.example" };
    vi.stubGlobal("fetch", serverFetch("0.2.0", bundleTarball(bundle.root, "0.2.0")));
    await asEntry(bundle.entry, async () => {
      const yes = captureIo(env);
      expect(await runUpdateCommand(["--yes"], yes.io, { kind: "npm-bundle", version: "0.1.0" }), yes.text()).toBe(0);
    });
    expect(versionOf(bundle.pkgDir)).toBe("0.2.0");
  });

  it("non-blocking auto-update lock skips cleanly when another live updater holds the lock", async () => {
    const env = { OMEGA_HOME: scratch("omega-auto-lock-home-") };
    const lockDir = autoUpdateLockPath(env);
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(path.join(lockDir, "owner.json"), JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
    const ran = vi.fn(async () => "ran");
    const res = await withAutoUpdateLock(env, ran);
    expect(res).toEqual({ acquired: false });
    expect(ran).not.toHaveBeenCalled();

    // Dead PID lock is reclaimed cleanly.
    writeFileSync(path.join(lockDir, "owner.json"), JSON.stringify({ pid: 99999999, createdAt: 0 }));
    const reclaimed = await withAutoUpdateLock(env, ran);
    expect(reclaimed).toEqual({ acquired: true, value: "ran" });
    expect(existsSync(lockDir)).toBe(false);
  });
});
