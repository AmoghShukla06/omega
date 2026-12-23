/**
 * Focused tests for automatic background bundle self-updates, GitHub Releases SHA256SUMS.txt
 * update resolution, opt-outs (OMEGA_NO_UPDATE_CHECK / OMEGA_NO_AUTO_UPDATE / OMEGA_AUTO_UPDATE=0),
 * concurrency lock safety, and 1-command rollback preservation after an automatic swap.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  autoUpdateLockPath,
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
import { processInfo } from "./process-info.js";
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

  it("keeps the version, and says why once, when it cannot tell whether another session of the bundle is open", async () => {
    const bundle = installShBundle("0.1.0");
    const env = { OMEGA_HOME: scratch("omega-auto-unclear-home-"), OMEGA_RELEASE_BASE_URL: "https://r.example" };
    const log = path.join(env.OMEGA_HOME, "auto-update.log");
    const background = async (version: string): Promise<void> => {
      const serve = vi.fn(serverFetch(version, bundleTarball(bundle.root, version)));
      vi.stubGlobal("fetch", serve as unknown as typeof fetch);
      const unclear = { waitForLauncherExit: async () => true, otherBundleProcesses: () => undefined };
      await asEntry(bundle.entry, async () => {
        expect(await runUpdateCommand(["--auto", "--background"], captureIo(env).io, { kind: "npm-bundle", version: "0.1.0" }, unclear)).toBe(0);
      });
      expect(serve.mock.calls.map(([url]) => String(url))).toEqual(["https://r.example/stable/latest.json"]); // asked, nothing downloaded
      expect(versionOf(bundle.pkgDir)).toBe("0.1.0");
    };
    const launch = (): string => {
      const out = captureIo(env);
      maybeShowUpdateNotice(out.io, bundle.root, env, { spawn: () => ({ unref: () => {} }) });
      return out.text();
    };
    const why = " (it did not update itself: it cannot tell whether another omega is open, see auto-update.log)";
    await background("0.1.0");
    expect([launch(), existsSync(log)]).toEqual(["", false]);
    await background("0.2.0");
    expect(readFileSync(log, "utf8")).toMatch(
      /^\S+Z omega 0\.1\.0 was not updated to 0\.2\.0: omega cannot tell whether another omega runs from this install\. omega 0\.1\.0 is still installed\.\n$/u
    );
    expect([launch(), launch()]).toEqual([`↑ omega 0.2.0 is available — run \`omega update\`${why}\n`, "↑ omega 0.2.0 is available — run `omega update`\n"]);
    await background("0.2.0"); // the next day, the same version
    expect(launch()).toBe("↑ omega 0.2.0 is available — run `omega update`\n");
    persistUpdateCheckState({ skippedVersion: "0.3.0" }, env); // rolled back from it: that is why it is not installed
    rmSync(log);
    await background("0.3.0");
    expect([existsSync(log), readUpdateCheckState(env)]).toEqual([false, expect.objectContaining({ latestVersion: "0.3.0", skippedVersion: "0.3.0" })]);
    expect(readUpdateCheckState(env)?.sessionsUnclear).toBeUndefined();
    vi.stubGlobal("fetch", async () => new Response("", { status: 503 }));
    await asEntry(bundle.entry, () => runUpdateCommand(["--auto", "--background"], captureIo(env).io, { kind: "npm-bundle", version: "0.1.0" }, { waitForLauncherExit: async () => true, otherBundleProcesses: () => undefined }));
    expect(readUpdateCheckState(env)?.latestVersion).toBe("0.3.0"); // the server did not answer: what was known stays
  });

  it("keeps the version when a chat opens during the download, and installs that download the next time", async () => {
    const bundle = installShBundle("0.1.0", { base: "https://r.example", channel: "stable" });
    const env = { OMEGA_HOME: scratch("omega-auto-home-") };
    const server = serverFetch("0.2.0", bundleTarball(bundle.root, "0.2.0"));
    const kept = path.join(path.dirname(bundle.pkgDir), ".cli.download.tgz");
    let downloads = 0;
    vi.stubGlobal("fetch", (async (input: string | URL | Request) => {
      if (String(input).endsWith(".tgz")) downloads += 1;
      return server(input);
    }) as typeof fetch);
    const background = (open: () => boolean): Promise<number> =>
      asEntry(bundle.entry, () =>
        runUpdateCommand(["--auto", "--background"], captureIo(env).io, { kind: "npm-bundle", version: "0.1.0" }, {
          waitForLauncherExit: async () => true,
          otherBundleProcesses: () => (open() ? [4242] : []),
        }),
      );
    for (const damaged of [false, true]) {
      downloads = 0;
      expect(await background(() => downloads > 0)).toBe(0);
      expect([versionOf(bundle.pkgDir), downloads, existsSync(kept), readUpdateCheckState(env)]).toEqual(["0.1.0", 1, true, undefined]);
      if (damaged) writeFileSync(kept, "x");
      expect(await background(() => false)).toBe(0);
      expect([versionOf(bundle.pkgDir), downloads, existsSync(kept)]).toEqual(["0.2.0", damaged ? 2 : 1, false]);
      expect(readUpdateCheckState(env)).toMatchObject({ autoUpdatedFrom: "0.1.0", autoUpdatedTo: "0.2.0" });
      rmSync(path.join(env.OMEGA_HOME, "update-check.json"));
      rmSync(bundle.pkgDir, { recursive: true });
      writeBundle(bundle.pkgDir, "0.1.0", { helper: false });
    }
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

  it("takes a lock without a readable owner once it is some seconds old, and waits for a new one", async () => {
    const env = { OMEGA_HOME: scratch("omega-auto-lock-home-") };
    const lockDir = autoUpdateLockPath(env);
    const free = { acquired: true, value: "ran" };
    const take = (now?: number): Promise<unknown> => withAutoUpdateLock(env, async () => "ran", now);
    for (const owner of [undefined, "", '{"pid":1', "null", '{"pid":"x"}']) {
      mkdirSync(lockDir, { recursive: true });
      if (owner !== undefined) writeFileSync(path.join(lockDir, "owner.json"), owner);
      expect(await take(), String(owner)).toEqual({ acquired: false }); // its update may be about to write it
      const before = new Date(Date.now() - 30_000);
      utimesSync(lockDir, before, before);
      expect(await take(), String(owner)).toEqual(free);
      expect(readdirSync(env.OMEGA_HOME)).toEqual([]);
    }
    mkdirSync(lockDir); // made before the clock was set back
    utimesSync(lockDir, new Date(Date.now() + 3_600_000), new Date(Date.now() + 3_600_000));
    expect(await take()).toEqual(free);
    // An update that was killed while it took a lock over does not block for long either.
    mkdirSync(lockDir);
    writeFileSync(`${lockDir}.takeover`, "");
    const later = Date.now() + 30_000;
    const before = new Date(Date.now() - 30_000);
    utimesSync(lockDir, before, before);
    expect(await take()).toEqual({ acquired: false });
    expect(await take(later)).toEqual(free);
    expect(readdirSync(env.OMEGA_HOME)).toEqual([]);
  });

  it("tells a running update from a process that got the number of a killed one", async (test) => {
    if (processInfo(process.pid) === undefined) test.skip(); // Windows
    const env = { OMEGA_HOME: scratch("omega-auto-lock-home-") };
    const lockDir = autoUpdateLockPath(env);
    const minute = 60_000;
    const run = async (title: string): Promise<{ pid: number; taken: (createdAt: number, now?: number) => Promise<boolean>; end: () => void }> => {
      const child = spawn(process.execPath, ["-e", `process.title = ${JSON.stringify(title)}; console.log("up"); setInterval(() => {}, 1000)`], { stdio: ["ignore", "pipe", "ignore"] });
      await new Promise((resolve) => child.stdout.once("data", resolve));
      const pid = child.pid!;
      const taken = async (createdAt: number, now?: number): Promise<boolean> => {
        mkdirSync(lockDir, { recursive: true });
        writeFileSync(path.join(lockDir, "owner.json"), JSON.stringify({ pid, createdAt }));
        return (await withAutoUpdateLock(env, async () => undefined, now)).acquired;
      };
      return { pid, taken, end: () => child.kill("SIGKILL") };
    };
    const [omega, other] = [await run("omega"), await run("sleeper")];
    try {
      const now = Date.now();
      expect(processInfo(omega.pid)?.command).toMatch(/^omega( |$)/u);
      expect(Math.abs((processInfo(omega.pid)?.startedAt ?? 0) - now)).toBeLessThan(minute);
      // The lock is older than the process: not its lock. Another omega waits, as the clock may have been set forward.
      expect(await other.taken(now - 5 * minute)).toBe(true);
      expect(await omega.taken(now - 5 * minute)).toBe(false);
      expect(await omega.taken(now - 11 * minute)).toBe(true);
      // The process is older than the lock: an update by hand keeps it as long as it runs.
      expect(await omega.taken(now, now + 5 * minute)).toBe(false);
      expect(await omega.taken(now, now + 120 * minute)).toBe(false);
      expect(await other.taken(now, now + 5 * minute)).toBe(false);
      expect(await other.taken(now, now + 11 * minute)).toBe(true);
    } finally {
      omega.end();
      other.end();
    }
  });

  it("leaves a lock that another update took over meanwhile", async () => {
    const env = { OMEGA_HOME: scratch("omega-auto-lock-home-") };
    const owner = path.join(autoUpdateLockPath(env), "owner.json");
    const theirs = JSON.stringify({ pid: process.ppid, createdAt: Date.now() });
    await withAutoUpdateLock(env, async () => writeFileSync(owner, theirs));
    expect(readFileSync(owner, "utf8")).toBe(theirs);
  });
});
