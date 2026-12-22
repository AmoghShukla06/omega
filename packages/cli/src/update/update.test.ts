import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { decideUpdateAction, parseCount } from "./git-update.js";
import {
  bundleUpdateNoticeFor,
  cachedUpdateNotice,
  persistUpdateCheckState,
  readUpdateCheckState,
  updateCheckCachePath,
  updateCheckDue,
  updateNoticeFor
} from "./start-notice.js";
import {
  cacheFromOutcome,
  classifyInstall,
  decideRollback,
  detectInstallMethod,
  formatRollbackInstruction,
  maybeShowUpdateNotice,
  renderBundleCheckLine,
  renderBundleOutcome,
  runUpdateCommand,
  updateInstructionFor
} from "./update-command.js";
import { DEFAULT_RELEASE_BASE_URL, resolveReleaseSource, type LatestManifest } from "./release-source.js";
import { runPrivacyCommand } from "../chat/privacy-surface.js";

function tempHomeEnv(): NodeJS.ProcessEnv {
  return { OMEGA_HOME: mkdtempSync(path.join(tmpdir(), "omega-update-test-")) };
}

describe("decideUpdateAction", () => {
  it("not-git when not a repo", () => {
    expect(decideUpdateAction({ isGitRepo: false, hasUpstream: false, behind: 0 })).toEqual({ kind: "not-git" });
  });
  it("no-upstream when a repo has no tracking branch", () => {
    expect(decideUpdateAction({ isGitRepo: true, hasUpstream: false, behind: 0 })).toEqual({ kind: "no-upstream" });
  });
  it("up-to-date when not behind", () => {
    expect(decideUpdateAction({ isGitRepo: true, hasUpstream: true, behind: 0 })).toEqual({ kind: "up-to-date" });
  });
  it("behind reports the count", () => {
    expect(decideUpdateAction({ isGitRepo: true, hasUpstream: true, behind: 4 })).toEqual({ kind: "behind", behind: 4 });
  });
});

describe("parseCount", () => {
  it("parses a count and defends against junk", () => {
    expect(parseCount("3\n")).toBe(3);
    expect(parseCount("")).toBe(0);
    expect(parseCount("nope")).toBe(0);
  });
});

describe("start-notice helpers", () => {
  it("updateNoticeFor: undefined when up to date, a line when behind", () => {
    expect(updateNoticeFor(0)).toBeUndefined();
    expect(updateNoticeFor(undefined)).toBeUndefined();
    expect(updateNoticeFor(1)).toMatch(/1 update available/);
    expect(updateNoticeFor(3)).toMatch(/3 updates available/);
  });
  it("cachedUpdateNotice reads the cached behind count", () => {
    expect(cachedUpdateNotice({ behind: 2 })).toMatch(/2 updates/);
    expect(cachedUpdateNotice({ behind: 0 })).toBeUndefined();
    expect(cachedUpdateNotice(undefined)).toBeUndefined();
  });
  it("updateCheckDue: due when never checked or older than the interval", () => {
    const day = 24 * 60 * 60 * 1000;
    expect(updateCheckDue(undefined, 1000)).toBe(true);
    expect(updateCheckDue({ lastCheck: 0 }, day + 1)).toBe(true);
    expect(updateCheckDue({ lastCheck: 1000 }, 1000 + day - 1)).toBe(false);
  });
});

describe("per-user notice cache (~/.omega/update-check.json)", () => {
  it("lives under the (OMEGA_HOME-overridable) per-user dir, not the workspace", () => {
    const env = tempHomeEnv();
    expect(updateCheckCachePath(env)).toBe(path.join(env.OMEGA_HOME!, "update-check.json"));
  });

  it("round-trips atomically with 0600 and no leftover tmp file", () => {
    const env = tempHomeEnv();
    expect(persistUpdateCheckState({ lastCheck: 123, behind: 2 }, env)).toBe(true);
    expect(readUpdateCheckState(env)).toEqual({ lastCheck: 123, behind: 2 });
    const mode = statSync(updateCheckCachePath(env)).mode & 0o777;
    expect(mode).toBe(0o600);
    expect(readdirSync(env.OMEGA_HOME!).filter((name) => name.includes(".tmp-"))).toEqual([]);
  });

  it("missing cache reads as undefined (first run)", () => {
    expect(readUpdateCheckState(tempHomeEnv())).toBeUndefined();
  });

  it("a corrupt cache is quarantined to *.corrupt-<ts>, then treated as absent", () => {
    const env = tempHomeEnv();
    writeFileSync(updateCheckCachePath(env), "{nope", "utf8");
    expect(readUpdateCheckState(env)).toBeUndefined();
    const names = readdirSync(env.OMEGA_HOME!);
    const quarantined = names.filter((name) => name.startsWith("update-check.json.corrupt-"));
    expect(quarantined).toHaveLength(1);
    expect(readFileSync(path.join(env.OMEGA_HOME!, quarantined[0]!), "utf8")).toBe("{nope");
    expect(names).not.toContain("update-check.json");
  });

  it("mis-shaped fields are dropped at the read boundary", () => {
    const env = tempHomeEnv();
    writeFileSync(updateCheckCachePath(env), JSON.stringify({ lastCheck: "soon", behind: -3 }), "utf8");
    expect(readUpdateCheckState(env)).toEqual({});
  });
});

/** The thin manifest bundle.mjs writes (install.sh installs exactly this package). */
const THIN_MANIFEST = { name: "@omega/cli", version: "0.1.0", type: "module", bin: { omega: "./omega-launch.cjs" } };
/** The manifest scripts/release/stage-npm.mjs writes for the registry package (stageCli). */
const STAGED_MANIFEST = {
  name: "@futureagi/omega",
  version: "0.1.0",
  type: "module",
  bin: { omega: "./omega-launch.cjs" },
  omegaRelease: { schemaVersion: 1, published: { cli: "@futureagi/omega", core: "@futureagi/omega-core", sdk: "@futureagi/omega-sdk" } }
};

/** install.sh's committed layout (install.sh: write_artifact_owner, `npm install --prefix <stage>/install <tarball>`). */
function installShLayout(): { readonly installDir: string; readonly entry: string } {
  // install.sh records canonical paths (its canonical_prospective_path), so the receipt does too.
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-installsh-")));
  const installDir = path.join(root, "share", "omega");
  const pkgDir = path.join(installDir, "node_modules", "@omega", "cli");
  mkdirSync(pkgDir, { recursive: true });
  mkdirSync(path.join(installDir, "node_modules", ".bin"), { recursive: true });
  writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify(THIN_MANIFEST), "utf8");
  writeFileSync(path.join(pkgDir, "omega.mjs"), "// entry\n", "utf8");
  writeFileSync(path.join(pkgDir, "omega-launch.cjs"), "// launcher\n", "utf8");
  symlinkSync("../@omega/cli/omega-launch.cjs", path.join(installDir, "node_modules", ".bin", "omega"));
  writeFileSync(
    path.join(installDir, ".omega-install-owner"),
    `omega-cli-install-owner-v1\nid=1.2.3\ninstall=${installDir}\ncommand=${root}/bin/omega\ntarget=${installDir}/node_modules/.bin/omega\n`,
    "utf8"
  );
  return { installDir, entry: path.join(pkgDir, "omega.mjs") };
}

/** `npm install -g --prefix <prefix> <published name>` from a registry. */
function registryLayout(manifest: Record<string, unknown> = STAGED_MANIFEST): string {
  const prefix = mkdtempSync(path.join(tmpdir(), "omega-registry-"));
  const pkgDir = path.join(prefix, "lib", "node_modules", "@futureagi", "omega");
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify(manifest), "utf8");
  writeFileSync(path.join(pkgDir, "omega.mjs"), "// entry\n", "utf8");
  return path.join(pkgDir, "omega.mjs");
}

describe("classifyInstall (pure)", () => {
  it("install.sh's bundle lives under its own node_modules and is still the self-updating bundle, with no npm name", () => {
    expect(
      classifyInstall({
        entryPath: "/home/u/.local/share/omega/node_modules/@omega/cli/omega.mjs",
        nearestPackage: { name: "@omega/cli", version: "0.1.0", bin: { omega: "./omega-launch.cjs" } }
      })
    ).toEqual({ kind: "npm-bundle", version: "0.1.0" });
    expect(classifyInstall({ entryPath: "/opt/omega/omega.mjs" })).toEqual({ kind: "npm-bundle" });
  });
  it("only a manifest carrying the release identity is npm's, wherever npm put it", () => {
    for (const entryPath of ["/usr/lib/node_modules/@futureagi/omega/omega.mjs", "/home/u/proj/node_modules/.pnpm/x/node_modules/@futureagi/omega/omega.mjs"]) {
      expect(
        classifyInstall({ entryPath, nearestPackage: { name: "@futureagi/omega", version: "0.1.0", bin: { omega: "./omega-launch.cjs" }, publishedAs: "@futureagi/omega" } })
      ).toEqual({ kind: "npm-registry", packageName: "@futureagi/omega", version: "0.1.0" });
    }
  });
  it("a bundle under node_modules without the release identity is never classified by its path", () => {
    expect(
      classifyInstall({ entryPath: "/x/node_modules/@futureagi/omega/omega.mjs", nearestPackage: { name: "@futureagi/omega", version: "0.2.0" } })
    ).toEqual({ kind: "npm-bundle", version: "0.2.0" });
  });
  it("thin package.json bin alone is enough (entry renamed by a shim)", () => {
    expect(classifyInstall({ entryPath: "/x/bin/omega", nearestPackage: { name: "@omega/cli", bin: { omega: "./omega.mjs" } } }).kind).toBe("npm-bundle");
  });
  it("entry inside a git repo → git-checkout with that root (source bin is dist/index.js)", () => {
    expect(
      classifyInstall({
        entryPath: "/repo/packages/cli/dist/index.js",
        nearestPackage: { name: "@omega/cli", version: "0.0.1", bin: { omega: "./dist/index.js" } },
        checkoutRoot: "/repo"
      })
    ).toEqual({ kind: "git-checkout", root: "/repo" });
  });
  it("no facts → unknown", () => {
    expect(classifyInstall({})).toEqual({ kind: "unknown" });
    expect(classifyInstall({ entryPath: "/somewhere/index.js" })).toEqual({ kind: "unknown" });
  });
});

describe("detectInstallMethod (probed)", () => {
  it("detects a real on-disk bundle layout without git", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-bundle-"));
    writeFileSync(path.join(dir, "omega.mjs"), "// entry\n", "utf8");
    writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ name: "@omega/cli", version: "0.1.0", bin: { omega: "./omega.mjs" } }),
      "utf8"
    );
    expect(detectInstallMethod(path.join(dir, "omega.mjs"))).toEqual({ kind: "npm-bundle", version: "0.1.0" });
  });
  it("install.sh's real layout (node_modules/@omega/cli beside .omega-install-owner) is the self-updating bundle", () => {
    const { installDir, entry } = installShLayout();
    try {
      expect(detectInstallMethod(entry)).toEqual({ kind: "npm-bundle", version: "0.1.0" });
      // The PATH command is a symlink chain into the install; the launcher resolves to the same omega.mjs.
      const viaLink = path.join(path.dirname(entry), "omega-via-link.mjs");
      symlinkSync(entry, viaLink);
      expect(detectInstallMethod(viaLink)).toEqual({ kind: "npm-bundle", version: "0.1.0" });
    } finally {
      rmSync(path.dirname(path.dirname(installDir)), { recursive: true, force: true });
    }
  });
  it("the staged release package installed from a registry is npm's, under the name its manifest records, with its global prefix", () => {
    const entry = registryLayout();
    const prefix = realpathSync(path.resolve(path.dirname(entry), "..", "..", "..", ".."));
    expect(detectInstallMethod(entry)).toEqual({ kind: "npm-registry", packageName: "@futureagi/omega", version: "0.1.0", prefix });
  });
  it("a release identity that names a third-party-held package, or disagrees with the manifest, is no identity", () => {
    const held = registryLayout({ ...STAGED_MANIFEST, omegaRelease: { schemaVersion: 1, published: { cli: "@futureagi/omega", core: "@omega/core" } } });
    expect(detectInstallMethod(held).kind).toBe("npm-bundle");
    const mismatched = registryLayout({ ...STAGED_MANIFEST, omegaRelease: { schemaVersion: 1, published: { cli: "@futureagi/other" } } });
    expect(detectInstallMethod(mismatched).kind).toBe("npm-bundle");
  });
  it("empty entry path → unknown (explicit undefined falls back to process.argv[1])", () => {
    expect(detectInstallMethod("")).toEqual({ kind: "unknown" });
  });
});

describe("updateInstructionFor — install-aware copy", () => {
  it("npm bundle points at the self-hosted release route, and names no npm package", () => {
    const copy = updateInstructionFor({ kind: "npm-bundle", version: "0.1.0" });
    expect(copy).toContain("omega update --yes");
    expect(copy).toContain("omega 0.1.0");
    expect(copy).toContain("not from a package registry");
    expect(copy).not.toMatch(/\bnpm (i|install)\b/);
    expect(copy).not.toContain("@omega/");
    expect(copy).not.toContain("reinstall");
  });
  it("a global registry install names npm, the package it was installed as and its prefix; a project's copy, the project command", () => {
    const copy = updateInstructionFor({ kind: "npm-registry", packageName: "@futureagi/omega", version: "0.1.0", prefix: "/usr/local" });
    expect(copy).toContain("npm install -g @futureagi/omega@latest");
    expect(copy).toContain("/usr/local");
    expect(copy).not.toContain("@omega/");
    const local = updateInstructionFor({ kind: "npm-registry", packageName: "@futureagi/omega", version: "0.1.0" });
    expect(local).toContain("`npm install @futureagi/omega@latest` in that project");
    expect(local).not.toContain("-g");
  });
  it("git checkout names the checkout and both update routes", () => {
    const copy = updateInstructionFor({ kind: "git-checkout", root: "/repo" });
    expect(copy).toContain("/repo");
    expect(copy).toContain("git -C /repo pull --ff-only");
    expect(copy).toContain("pnpm --filter @omega/cli build");
  });
  it("unknown stays honest and names both real routes", () => {
    const copy = updateInstructionFor({ kind: "unknown" });
    expect(copy).toContain("couldn't determine");
    expect(copy).toContain("omega update --yes");
    expect(copy).toContain("git pull + rebuild");
    expect(copy).toContain("a package registry: npm, with the package name it was installed as");
    expect(copy).not.toContain("npm i -g");
    expect(copy).not.toContain("not published to npm");
    expect(copy).not.toContain("@omega/");
  });
});

describe("decideRollback — route from install method; the pack's prior version only for a registry install (pure)", () => {
  const prior = { version: "0.1.0", priorVersion: "0.0.1" };

  it("a registry install rolls back with the exact pinned npm command for the name it was installed as", () => {
    expect(decideRollback({ kind: "npm-registry", packageName: "@futureagi/omega", version: "0.1.0" }, prior)).toEqual({
      kind: "npm-command",
      packageName: "@futureagi/omega",
      priorVersion: "0.0.1"
    });
  });
  it("install.sh's bundle rolls back to the copy `omega update --yes` kept, never with an npm command (bundle-rollback.ts)", () => {
    expect(decideRollback({ kind: "npm-bundle", version: "0.1.0" }, prior)).toEqual({ kind: "kept-install" });
  });
  it("a git checkout undoes what the last `omega update` recorded, never a release tag (checkout-rollback.ts)", () => {
    expect(decideRollback({ kind: "git-checkout", root: "/repo" }, prior)).toEqual({ kind: "checkout-record", root: "/repo" });
  });
  it("no recorded prior version → unknown-prior for a registry install (never guesses a version); the local routes need none", () => {
    expect(decideRollback({ kind: "npm-registry", packageName: "@futureagi/omega" }, undefined)).toEqual({ kind: "unknown-prior", method: "npm-registry", packageName: "@futureagi/omega" });
    expect(decideRollback({ kind: "npm-bundle" }, undefined).kind).toBe("kept-install");
    expect(decideRollback({ kind: "git-checkout", root: "/repo" }, { version: "0.1.0" }).kind).toBe("checkout-record");
  });
  it("unknown install → unsupported", () => {
    expect(decideRollback({ kind: "unknown" }, prior)).toEqual({ kind: "unsupported" });
  });
});

describe("formatRollbackInstruction — exact copy (pure)", () => {
  it("npm command names the pinned version", () => {
    const copy = formatRollbackInstruction({ kind: "npm-command", packageName: "@futureagi/omega", priorVersion: "0.0.1" });
    expect(copy).toContain("npm i -g @futureagi/omega@0.0.1");
    expect(copy).toContain("prior release 0.0.1");
  });
  it("with nothing kept, the bundle's copy re-runs install.sh and names no npm package", () => {
    const copy = formatRollbackInstruction(decideRollback({ kind: "npm-bundle", version: "0.1.0" }, { version: "0.1.0", priorVersion: "0.0.1" }));
    expect(copy).toContain("sh install.sh");
    expect(copy).not.toMatch(/\bnpm (i|install)\b/);
    expect(copy).not.toContain("@omega/");
  });
  it("with nothing kept, the release installer's bundle installs a version with that installer, from the server it recorded", () => {
    const installer = { baseUrl: "https://releases.futureagi.com", channel: "stable" };
    const copy = formatRollbackInstruction(decideRollback({ kind: "npm-bundle", version: "0.1.0" }, { version: "0.1.0", priorVersion: "0.0.1" }, installer));
    expect(copy).toContain("curl -fsSL https://releases.futureagi.com/install.sh | sh -s -- --version <version>`");
    expect(copy).not.toContain("Omega checkout");
    const beta = formatRollbackInstruction(decideRollback({ kind: "npm-bundle", version: "0.2.0" }, { version: "0.2.0" }, { ...installer, channel: "beta" }));
    expect(beta).toContain("curl -fsSL https://releases.futureagi.com/install.sh | sh -s -- --version <version> --channel beta");
    for (const text of [copy, beta]) {
      expect(text).not.toMatch(/\bnpm (i|install)\b/);
      expect(text).not.toContain("@omega/");
    }
  });
  it("with nothing recorded, a git checkout names the checkout and how to go back by hand, and no release tag", () => {
    const copy = formatRollbackInstruction({ kind: "checkout-record", root: "/repo" });
    expect(copy).toContain("git -C /repo checkout <commit>, then pnpm install && pnpm build");
    expect(copy).not.toContain("@omega/cli@");
  });
  it("unknown-prior names the package this CLI was installed as, and never a held @omega/* name", () => {
    const named = formatRollbackInstruction(decideRollback({ kind: "npm-registry", packageName: "@futureagi/omega", version: "0.2.0" }, undefined));
    expect(named).toContain("npm i -g @futureagi/omega@<version>");
    const bundle = formatRollbackInstruction(decideRollback({ kind: "npm-bundle", version: "0.2.0" }, { version: "0.2.0" }));
    expect(bundle).toContain("sh install.sh");
    expect(bundle).not.toMatch(/\bnpm (i|install)\b/);
    const unknown = formatRollbackInstruction(decideRollback({ kind: "unknown" }, undefined));
    expect(unknown).toContain("Reinstall the prior version the way you installed it");
    const checkout = formatRollbackInstruction(decideRollback({ kind: "git-checkout", root: "/repo" }, undefined));
    expect(checkout).toContain("check it out and rebuild");
    for (const copy of [named, bundle, unknown, checkout]) expect(copy).not.toContain("@omega/");
  });
  it("unknown-prior + unsupported stay honest", () => {
    expect(formatRollbackInstruction({ kind: "unknown-prior", method: "npm-registry", packageName: "@futureagi/omega" })).toContain("no prior version");
    expect(formatRollbackInstruction({ kind: "unsupported" })).toContain("couldn't determine");
  });
});

describe("bundle-install startup notice (cache reads the remote version, not a commit count)", () => {
  it("names the remote version only when an update is available", () => {
    expect(bundleUpdateNoticeFor("0.2.0", true)).toMatch(/omega 0\.2\.0 is available/);
    expect(bundleUpdateNoticeFor("0.2.0", false)).toBeUndefined();
    expect(bundleUpdateNoticeFor(undefined, true)).toBeUndefined();
  });
  it("cachedUpdateNotice falls back to the bundle notice when there's no git 'behind' count", () => {
    expect(cachedUpdateNotice({ latestVersion: "0.2.0", updateAvailable: true })).toMatch(/omega 0\.2\.0/);
    expect(cachedUpdateNotice({ latestVersion: "0.2.0", updateAvailable: false })).toBeUndefined();
    // A git 'behind' count still wins for source checkouts.
    expect(cachedUpdateNotice({ behind: 3, latestVersion: "0.2.0", updateAvailable: true })).toMatch(/3 updates/);
  });
});

describe("renderBundleCheckLine — exact `--check` copy (pure)", () => {
  const manifest: LatestManifest = { version: "0.2.0", url: "https://r.example/x.tgz", sha256: "a".repeat(64) };
  it("up-to-date names the release source", () => {
    const line = renderBundleCheckLine(
      { kind: "up-to-date", currentVersion: "0.2.0", remoteVersion: "0.2.0" },
      "0.2.0",
      "0.2.0",
      "https://r.example"
    );
    expect(line).toContain("already up to date");
    expect(line).toContain("https://r.example");
  });
  it("update-available names the new version + the --yes hint", () => {
    const line = renderBundleCheckLine({ kind: "update-available", manifest }, "0.2.0", "0.0.1", "https://r.example");
    expect(line).toContain("omega 0.2.0 is available");
    expect(line).toContain("omega update --yes");
    expect(line).toContain("sha256");
  });
  it("node-too-old names the Node floor", () => {
    const line = renderBundleCheckLine(
      { kind: "node-too-old", remoteVersion: "0.2.0", requiredNode: 24, haveNode: 22 },
      "0.2.0",
      "0.0.1",
      "https://r.example"
    );
    expect(line).toContain("needs Node >= 24");
    expect(line).toContain("you have 22");
  });
});

describe("renderBundleOutcome + cacheFromOutcome (pure)", () => {
  it("swapped announces from → to and clears the update-available flag", () => {
    const [line, code] = renderBundleOutcome({ kind: "swapped", fromVersion: "0.0.1", toVersion: "0.2.0" });
    expect(line).toContain("updated omega 0.0.1 → 0.2.0");
    expect(code).toBe(0);
    expect(cacheFromOutcome({ kind: "swapped", fromVersion: "0.0.1", toVersion: "0.2.0" })).toEqual({
      latestVersion: "0.2.0",
      updateAvailable: false
    });
  });
  it("sha-mismatch refuses with a non-zero code and changes nothing", () => {
    const [line, code] = renderBundleOutcome({ kind: "sha-mismatch", expected: "a".repeat(64), actual: "b".repeat(64) });
    expect(line).toContain("does not match");
    expect(line).toContain("Nothing was changed");
    expect(code).toBe(1);
    expect(cacheFromOutcome({ kind: "sha-mismatch", expected: "a".repeat(64), actual: "b".repeat(64) })).toEqual({});
  });
  it("node-too-old is a non-zero exit; error surfaces the reason", () => {
    expect(renderBundleOutcome({ kind: "node-too-old", remoteVersion: "0.2.0", requiredNode: 24, haveNode: 22 })[1]).toBe(1);
    expect(renderBundleOutcome({ kind: "error", reason: "boom" })[0]).toContain("boom");
  });
});

// Audit: `omega update` used to report "already up to date" when the fetch itself failed (the stale
// upstream ref measures 0 behind). These drive the REAL git path against temp repos (no mocking) so
// the wiring — not just the pure decision — is covered.
describe("runUpdateCommand git-checkout flow (real temp repos)", () => {
  function captureIo(env: NodeJS.ProcessEnv): { io: { env: NodeJS.ProcessEnv; stdout: { write(value: string): boolean } }; text: () => string } {
    let out = "";
    return {
      io: { env, stdout: { write: (value: string) => { out += value; return true; } } },
      text: () => out
    };
  }

  function git(cwd: string, args: readonly string[]): void {
    execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, stdio: ["ignore", "ignore", "ignore"] });
  }

  /** A repo whose branch tracks a remote ref, with `origin` pointing at a path that does not exist. */
  function repoWithDeadRemote(): string {
    const repo = mkdtempSync(path.join(tmpdir(), "omega-update-dead-remote-"));
    git(repo, ["init"]);
    git(repo, ["commit", "--allow-empty", "-m", "init"]);
    const branch = execFileSync("git", ["branch", "--show-current"], { cwd: repo, encoding: "utf8" }).trim();
    // The upstream ref exists (so hasUpstream passes) but the remote it fetches from does not.
    git(repo, ["update-ref", `refs/remotes/origin/${branch}`, "HEAD"]);
    git(repo, ["remote", "add", "origin", path.join(repo, "no-such-remote.git")]);
    git(repo, ["branch", `--set-upstream-to=origin/${branch}`]);
    return repo;
  }

  it("a failed fetch says the CHECK could not complete (never 'already up to date'), exit 1", async () => {
    const repo = repoWithDeadRemote();
    try {
      const env = tempHomeEnv();
      const { io, text } = captureIo(env);
      const code = await runUpdateCommand(["--check"], io, { kind: "git-checkout", root: repo });
      expect(code).toBe(1);
      expect(text()).toContain("couldn't check for updates");
      expect(text()).not.toContain("already up to date");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("a working fetch with nothing upstream still reports up to date, exit 0", async () => {
    const repo = mkdtempSync(path.join(tmpdir(), "omega-update-live-remote-"));
    const remote = mkdtempSync(path.join(tmpdir(), "omega-update-remote-"));
    try {
      git(remote, ["init", "--bare"]);
      git(repo, ["init"]);
      git(repo, ["commit", "--allow-empty", "-m", "init"]);
      git(repo, ["remote", "add", "origin", remote]);
      const branch = execFileSync("git", ["branch", "--show-current"], { cwd: repo, encoding: "utf8" }).trim();
      git(repo, ["push", "-u", "origin", branch]);
      const env = tempHomeEnv();
      const { io, text } = captureIo(env);
      const code = await runUpdateCommand(["--check"], io, { kind: "git-checkout", root: repo });
      expect(code).toBe(0);
      expect(text()).toContain("already up to date");
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(remote, { recursive: true, force: true });
    }
  });
});

function captureOut(env: NodeJS.ProcessEnv): { io: { env: NodeJS.ProcessEnv; stdout: { write(value: string): boolean } }; text: () => string } {
  let out = "";
  return {
    io: { env, stdout: { write: (value: string) => { out += value; return true; } } },
    text: () => out
  };
}

function gitQuiet(cwd: string, args: readonly string[]): void {
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, stdio: ["ignore", "ignore", "ignore"] });
}

const BUNDLE = { kind: "npm-bundle", version: "0.0.1" } as const;
const MANIFEST_BODY = JSON.stringify({ version: "0.2.0", url: "https://r.example/stable/omega-cli-0.2.0.tgz", sha256: "a".repeat(64) });

/** A spawn spy for maybeShowUpdateNotice (never starts a process). */
function makeSpawnSpy() {
  return vi.fn((_command: string, _args: readonly string[], _options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv }) => ({ unref: () => undefined }));
}

/** A global-fetch spy that serves the given manifest body. */
function manifestFetchSpy() {
  return vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => new Response(MANIFEST_BODY, { status: 200 }));
}

// F-123 (P0): the shipped default release host (releases.futureagi.dev) is an unregistered domain, and
// the only integrity check (sha256) comes from the same host — so the default must be NO server.
describe("F-123 — no default release server: a bundle install makes no network request until one is configured", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("resolves no release source when neither OMEGA_RELEASE_BASE_URL nor ~/.omega/config.json names one", () => {
    expect(DEFAULT_RELEASE_BASE_URL).toBe("");
    expect(resolveReleaseSource(tempHomeEnv()).baseUrl).toBe("");
  });

  it("`--check` with no configured server performs ZERO fetches, says so, and exits non-zero", async () => {
    const fetchSpy = manifestFetchSpy();
    vi.stubGlobal("fetch", fetchSpy);
    const { io, text } = captureOut(tempHomeEnv());
    const code = await runUpdateCommand(["--check"], io, BUNDLE);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(text()).toContain("no release server is configured");
    expect(text()).toContain("OMEGA_RELEASE_BASE_URL");
    expect(code).toBe(1);
  });

  it("plain `omega update` and `--yes` with no configured server also make no request and exit 1", async () => {
    const fetchSpy = manifestFetchSpy();
    vi.stubGlobal("fetch", fetchSpy);
    for (const args of [[], ["--yes"]] as const) {
      const { io, text } = captureOut(tempHomeEnv());
      expect(await runUpdateCommand(args, io, BUNDLE)).toBe(1);
      expect(text()).toContain("no release server is configured");
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each<[string, Record<string, string>, string | undefined, string]>([
    ["an address without its scheme", { OMEGA_RELEASE_BASE_URL: "r.example/omega" }, undefined, 'OMEGA_RELEASE_BASE_URL is "r.example/omega"'],
    ["a scheme with a typo, with a good address in the config", { OMEGA_RELEASE_BASE_URL: "htps://r.example" }, '{"releaseBaseUrl":"https://other.example"}', "OMEGA_RELEASE_BASE_URL is"],
    ["a channel with a slash", { OMEGA_RELEASE_BASE_URL: "https://r.example", OMEGA_RELEASE_CHANNEL: "beta/2" }, undefined, 'OMEGA_RELEASE_CHANNEL is "beta/2"'],
    ["an address in the config", {}, '{"releaseBaseUrl":"r.example"}', '"releaseBaseUrl" in'],
    ["an address in the config that is no text", {}, '{"releaseBaseUrl":["https://r.example"]}', '"releaseBaseUrl" in'],
    ["a channel in the config", { OMEGA_RELEASE_BASE_URL: "https://r.example" }, '{"releaseChannel":"be ta"}', '"releaseChannel" in'],
    ["a config that is not JSON", {}, '{"releaseBaseUrl":"https://r.example",}', "is not a JSON object"],
    ["a config that is a list", {}, "[]", "is not a JSON object"],
  ])("names a release setting it cannot use, and asks no server: %s", async (_label, set, config, problem) => {
    const fetchSpy = manifestFetchSpy();
    vi.stubGlobal("fetch", fetchSpy);
    const env = { ...tempHomeEnv(), ...set };
    if (config !== undefined) writeFileSync(path.join(env.OMEGA_HOME!, "config.json"), config);
    for (const args of [[], ["--check"], ["--yes"]]) {
      const { io, text } = captureOut(env);
      expect(await runUpdateCommand(args, io, BUNDLE)).toBe(1);
      expect(text()).toContain(problem);
      expect(text()).toContain("nothing was checked or changed");
    }
    const background = captureOut(env);
    expect(await runUpdateCommand(["--check", "--background"], background.io, BUNDLE)).toBe(0);
    expect(background.text()).toBe("");
    // A launch starts no check that cannot ask a server.
    const spawnSpy = makeSpawnSpy();
    maybeShowUpdateNotice(captureOut(env).io, tmpdir(), env, { spawn: spawnSpy, detectMethod: () => BUNDLE });
    expect(spawnSpy).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("does not print a password that is in an address it cannot use", async () => {
    const { io, text } = captureOut({ ...tempHomeEnv(), OMEGA_RELEASE_BASE_URL: "htps://me:pwFAKE@r.example/x?token=pwFAKE" });
    expect(await runUpdateCommand(["--check"], io, BUNDLE)).toBe(1);
    expect(text()).toContain("OMEGA_RELEASE_BASE_URL");
    expect(text()).not.toContain("pwFAKE");
  });

  it.each<[string, Record<string, string>, string | undefined]>([
    ["blank settings beside a config", { OMEGA_RELEASE_BASE_URL: " ", OMEGA_RELEASE_CHANNEL: "" }, '{"releaseBaseUrl":"https://r.example"}'],
    ["blank and null settings in the config", { OMEGA_RELEASE_BASE_URL: "https://r.example" }, '{"releaseBaseUrl":"","releaseChannel":null}'],
    ["a wrong address in the config that the environment replaces", { OMEGA_RELEASE_BASE_URL: "https://r.example" }, '{"releaseBaseUrl":"nope"}'],
    ["a wrong channel in the config that the environment replaces", { OMEGA_RELEASE_BASE_URL: "https://r.example", OMEGA_RELEASE_CHANNEL: "stable" }, '{"releaseChannel":"be ta"}'],
    ["a broken config beside an address in the environment", { OMEGA_RELEASE_BASE_URL: "https://r.example" }, "{"],
  ])("still asks the server that is set: %s", async (_label, set, config) => {
    const fetchSpy = manifestFetchSpy();
    vi.stubGlobal("fetch", fetchSpy);
    const env = { ...tempHomeEnv(), ...set };
    if (config !== undefined) writeFileSync(path.join(env.OMEGA_HOME!, "config.json"), config);
    const { io, text } = captureOut(env);
    expect(await runUpdateCommand(["--check"], io, BUNDLE)).toBe(0);
    expect(text()).toContain("omega 0.2.0 is available");
    expect(String(fetchSpy.mock.calls[0]![0])).toBe("https://r.example/stable/latest.json");
  });

  it("a project's registry copy gets the npm command only: no request, and --yes changes nothing", async () => {
    const fetchSpy = manifestFetchSpy();
    vi.stubGlobal("fetch", fetchSpy);
    const REGISTRY = { kind: "npm-registry", packageName: "@futureagi/omega", version: "0.1.0" } as const;
    const env = { ...tempHomeEnv(), OMEGA_RELEASE_BASE_URL: "https://r.example" };
    const plain = captureOut(env);
    expect(await runUpdateCommand([], plain.io, REGISTRY)).toBe(0);
    expect(plain.text()).toContain("npm install @futureagi/omega@latest");
    expect(plain.text()).toContain("that project owns it, so omega changes nothing");
    const yes = captureOut(env);
    expect(await runUpdateCommand(["--yes"], yes.io, REGISTRY)).toBe(1);
    expect(yes.text()).toContain("that project owns it, so omega changes nothing");
    expect(fetchSpy).not.toHaveBeenCalled();
    // The launch refresh reads the registry (never the release server) and prints nothing; a project's copy is never updated by it.
    const background = captureOut(env);
    expect(await runUpdateCommand(["--check", "--background"], background.io, REGISTRY)).toBe(0);
    expect(background.text()).toBe("");
    expect(fetchSpy.mock.calls.map((call) => String(call[0]))).toEqual(["https://registry.npmjs.org/%40futureagi%2Fomega/latest"]);
    expect(formatRollbackInstruction(decideRollback(REGISTRY, { version: "0.1.0", priorVersion: "0.0.9" }))).toContain("npm i -g @futureagi/omega@0.0.9");
  });

  it("install.sh's bundle (its real layout, detected) keeps self-updating: --check reads the release server, no npm command", async () => {
    const { installDir, entry } = installShLayout();
    try {
      const method = detectInstallMethod(entry);
      const fetchSpy = manifestFetchSpy();
      vi.stubGlobal("fetch", fetchSpy);
      const unset = captureOut(tempHomeEnv());
      expect(await runUpdateCommand([], unset.io, method)).toBe(1);
      expect(unset.text()).toContain("no release server is configured");
      expect(fetchSpy).not.toHaveBeenCalled();
      const check = captureOut({ ...tempHomeEnv(), OMEGA_RELEASE_BASE_URL: "https://r.example" });
      expect(await runUpdateCommand(["--check"], check.io, method)).toBe(0);
      expect(String(fetchSpy.mock.calls[0]![0])).toBe("https://r.example/stable/latest.json");
      expect(check.text()).toContain("omega 0.2.0 is available");
      for (const text of [unset.text(), check.text()]) {
        expect(text).not.toMatch(/\bnpm (i|install)\b/);
        expect(text).not.toContain("@omega/");
      }
      const spawnSpy = makeSpawnSpy();
      const env = { ...tempHomeEnv(), OMEGA_RELEASE_BASE_URL: "https://r.example" };
      maybeShowUpdateNotice(captureOut(env).io, tmpdir(), env, { spawn: spawnSpy, detectMethod: () => method });
      expect(spawnSpy).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(path.dirname(path.dirname(installDir)), { recursive: true, force: true });
    }
  });

  it("with OMEGA_RELEASE_BASE_URL set, `--check` still reads {base}/{channel}/latest.json and reports the update", async () => {
    const fetchSpy = manifestFetchSpy();
    vi.stubGlobal("fetch", fetchSpy);
    const { io, text } = captureOut({ ...tempHomeEnv(), OMEGA_RELEASE_BASE_URL: "https://r.example" });
    const code = await runUpdateCommand(["--check"], io, BUNDLE);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(String(fetchSpy.mock.calls[0]![0])).toBe("https://r.example/stable/latest.json");
    expect(text()).toContain("omega 0.2.0 is available");
    expect(code).toBe(0);
  });

  it("with OMEGA_RELEASE_BASE_URL set, `--yes` on install.sh's install against an up-to-date manifest reports up to date (no download)", async () => {
    const { installDir, entry } = installShLayout();
    writeFileSync(path.join(path.dirname(entry), "package.json"), JSON.stringify({ ...THIN_MANIFEST, version: "0.2.0" }), "utf8");
    const argv = [...process.argv];
    process.argv[1] = entry; // the command swaps the install the running entry belongs to
    try {
      const fetchSpy = manifestFetchSpy();
      vi.stubGlobal("fetch", fetchSpy);
      const { io, text } = captureOut({ ...tempHomeEnv(), OMEGA_RELEASE_BASE_URL: "https://r.example" });
      const code = await runUpdateCommand(["--yes"], io, { kind: "npm-bundle", version: "0.2.0" });
      expect(fetchSpy).toHaveBeenCalledTimes(1); // the manifest only — no tarball
      expect(text()).toContain("already up to date");
      expect(code).toBe(0);
    } finally {
      process.argv.splice(0, process.argv.length, ...argv);
      rmSync(path.dirname(path.dirname(installDir)), { recursive: true, force: true });
    }
  });

  it("`--yes` on a bundle install.sh does not own (no receipt beside it) sends no request and swaps nothing", async () => {
    const { installDir, entry } = installShLayout();
    rmSync(path.join(installDir, ".omega-install-owner"));
    const argv = [...process.argv];
    process.argv[1] = entry;
    try {
      const fetchSpy = manifestFetchSpy();
      vi.stubGlobal("fetch", fetchSpy);
      const { io, text } = captureOut({ ...tempHomeEnv(), OMEGA_RELEASE_BASE_URL: "https://r.example" });
      const code = await runUpdateCommand(["--yes"], io, { kind: "npm-bundle", version: "0.0.1" });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(text()).toContain("not replacing these files, and nothing was requested or downloaded: there is no install.sh receipt");
      expect(text()).not.toContain("@omega/");
      expect(code).toBe(1);
    } finally {
      process.argv.splice(0, process.argv.length, ...argv);
      rmSync(path.dirname(path.dirname(installDir)), { recursive: true, force: true });
    }
  });

  it("the chat-launch refresh spawns NOTHING for a bundle install with no configured server", () => {
    const spawnSpy = makeSpawnSpy();
    const env = tempHomeEnv();
    maybeShowUpdateNotice(captureOut(env).io, tmpdir(), env, { spawn: spawnSpy, detectMethod: () => BUNDLE });
    expect(spawnSpy).not.toHaveBeenCalled();
  });

  it("the chat-launch refresh still spawns for a configured server, and for a source checkout (git path unchanged)", () => {
    const configured = makeSpawnSpy();
    const env = { ...tempHomeEnv(), OMEGA_RELEASE_BASE_URL: "https://r.example" };
    maybeShowUpdateNotice(captureOut(env).io, tmpdir(), env, { spawn: configured, detectMethod: () => BUNDLE });
    expect(configured).toHaveBeenCalledTimes(1);
    expect(configured.mock.calls[0]![1]).toEqual(expect.arrayContaining(["update", "--check"]));

    const checkout = makeSpawnSpy();
    const env2 = tempHomeEnv();
    maybeShowUpdateNotice(captureOut(env2).io, tmpdir(), env2, { spawn: checkout, detectMethod: () => ({ kind: "git-checkout", root: "/repo" }) });
    expect(checkout).toHaveBeenCalledTimes(1);
  });
});

// RELEASE-SERVER-CONTRACT.md "Startup notice": the daily refresh at launch never contacts the server a
// `curl | sh` installer recorded on its own; only a server the user configured. `omega update` and
// `omega update --check`, which the user runs, do use the recorded server (installer-release-source.test.ts).
describe("the startup refresh and the installer's recorded server", () => {
  it("a curl | sh copy with a recorded server and nothing configured spawns no refresh; one configured server does", () => {
    const argv = [...process.argv];
    const { installDir, entry } = installShLayout();
    try {
      writeFileSync(path.join(installDir, ".omega-release-source"), "omega-release-source-v1\nbase=https://releases.futureagi.com\nchannel=stable\n", "utf8");
      process.argv.splice(1, process.argv.length - 1, entry);
      const quiet = makeSpawnSpy();
      const env = tempHomeEnv();
      // The real install probe (no detectMethod seam): it finds this layout's receipts and recorded source.
      maybeShowUpdateNotice(captureOut(env).io, tmpdir(), env, { spawn: quiet });
      expect(quiet).not.toHaveBeenCalled();
      const configured = makeSpawnSpy();
      const named = { ...tempHomeEnv(), OMEGA_RELEASE_BASE_URL: "https://r.example" };
      maybeShowUpdateNotice(captureOut(named).io, tmpdir(), named, { spawn: configured });
      expect(configured).toHaveBeenCalledTimes(1);
      expect(configured.mock.calls[0]![1]).toEqual([entry, "update", "--check", "--background"]);
    } finally {
      process.argv.splice(0, process.argv.length, ...argv);
      rmSync(path.dirname(path.dirname(installDir)), { recursive: true, force: true });
    }
  });
});

describe("offline mode (OMEGA_OFFLINE)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });
  const METHODS = [
    BUNDLE,
    { kind: "npm-registry", packageName: "@futureagi/omega", version: "0.0.1", prefix: "/nowhere" },
    { kind: "homebrew", formula: "future-agi/tap/omega", version: "0.0.1", prefix: "/nowhere" },
    { kind: "git-checkout", root: tmpdir() }
  ] as const;

  it("the chat launch starts no refresh and prints no notice, for any kind of install", () => {
    for (const method of METHODS) {
      const env = { ...tempHomeEnv(), OMEGA_RELEASE_BASE_URL: "https://r.example" };
      persistUpdateCheckState({ latestVersion: "0.2.0", updateAvailable: true }, env);
      const launch = (extra: NodeJS.ProcessEnv): { readonly spawned: number; readonly text: string } => {
        const spawnSpy = makeSpawnSpy();
        const out = captureOut({ ...env, ...extra });
        maybeShowUpdateNotice(out.io, tmpdir(), { ...env, ...extra }, { spawn: spawnSpy, detectMethod: () => method, interactive: true });
        return { spawned: spawnSpy.mock.calls.length, text: out.text() };
      };
      expect(launch({ OMEGA_OFFLINE: "1" }), method.kind).toEqual({ spawned: 0, text: "" });
      expect(launch({ CI: undefined, GITHUB_ACTIONS: undefined }).text, method.kind).toContain("omega 0.2.0 is available");
    }
  });

  it("`omega update` makes no request and changes nothing: it says why and exits 1, and the background refresh exits 0 in silence", async () => {
    const fetchSpy = manifestFetchSpy();
    vi.stubGlobal("fetch", fetchSpy);
    const runStep = vi.fn(() => ({ status: 0 }));
    for (const method of METHODS) {
      const env = { ...tempHomeEnv(), OMEGA_RELEASE_BASE_URL: "https://r.example", OMEGA_OFFLINE: "1" };
      for (const args of [[], ["--check"], ["--yes"]]) {
        const { io, text } = captureOut(env);
        expect(await runUpdateCommand(args, io, method, { packageManager: { runStep, writable: () => true } }), `${method.kind} ${args.join(" ")}`).toBe(1);
        expect(text()).toContain("offline mode is on (OMEGA_OFFLINE), so nothing was requested or changed");
      }
      const refresh = captureOut(env);
      expect(await runUpdateCommand(["--check", "--background"], refresh.io, method)).toBe(0);
      expect(refresh.text()).toBe("");
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(runStep).not.toHaveBeenCalled();
  });
});

// F-107: a user-invoked `--check` that could not reach the release server exits non-zero (as the git
// path does on a failed fetch); only the detached chat-launch refresh keeps exiting 0.
describe("F-107 — unreachable release server", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("an interactive `--check` exits 1 when the configured server cannot be reached", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("connect ECONNREFUSED 127.0.0.1:9"); }));
    const { io, text } = captureOut({ ...tempHomeEnv(), OMEGA_RELEASE_BASE_URL: "http://127.0.0.1:9" });
    const code = await runUpdateCommand(["--check"], io, BUNDLE);
    expect(text()).toContain("couldn't reach the release server");
    expect(code).toBe(1);
  });

  it("says it could not reach the server only when no answer came, once, and names what was wrong with an answer that did", async () => {
    const at = "https://r.example/stable/latest.json";
    const key = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString();
    const signed = (sig: Response | Error): typeof fetch =>
      (async (input: string | URL | Request) => {
        if (!String(input).endsWith(".sig")) return new Response(MANIFEST_BODY, { status: 200 });
        if (sig instanceof Error) throw sig;
        return sig.clone();
      }) as unknown as typeof fetch;
    const cases: readonly [typeof fetch, string | undefined, string][] = [
      [async () => { throw new Error("boom"); }, undefined, `couldn't reach the release server at ${at}: boom`],
      [async () => new Response("", { status: 404 }), undefined, `the release server answered HTTP 404 for ${at}`],
      [async () => new Response("", { status: 500 }), undefined, `the release server answered HTTP 500 for ${at}`],
      [async () => new Response('{"version":'), undefined, `the release server answered with a bad manifest at ${at}: manifest is not valid JSON`],
      [signed(new Response(new Uint8Array(64))), key, `refused ${at}: Ed25519 signature verification failed`],
      [signed(new Response("", { status: 404 })), key, `the release server answered HTTP 404 for ${at}.sig, the signature OMEGA_RELEASE_PUBLIC_KEY requires`],
      [signed(new Error("boom")), key, `couldn't reach the release server at ${at}.sig: boom`],
      [signed(new Error("unused")), "junk", "OMEGA_RELEASE_PUBLIC_KEY is not a key"]
    ];
    const { installDir, entry } = installShLayout();
    const argv = [...process.argv];
    process.argv[1] = entry;
    try {
      for (const [fetchImpl, publicKey, expected] of cases) {
        for (const [args, prefix] of [[["--check"], "omega update — ✗ "], [["--yes"], "  ✗ update failed: "]] as const) {
          vi.stubGlobal("fetch", fetchImpl);
          const { io, text } = captureOut({ ...tempHomeEnv(), OMEGA_RELEASE_BASE_URL: "https://r.example", OMEGA_RELEASE_PUBLIC_KEY: publicKey });
          expect(await runUpdateCommand(args, io, BUNDLE), expected).toBe(1);
          expect(text()).toContain(prefix + expected);
          expect(text().match(/reach the release server/g)?.length ?? 0).toBe(expected.startsWith("couldn't") ? 1 : 0);
        }
      }
    } finally {
      process.argv.splice(0, process.argv.length, ...argv);
      rmSync(path.dirname(path.dirname(installDir)), { recursive: true, force: true });
    }
  });

  it("the detached background refresh (spawned with --background) still exits 0", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("connect ECONNREFUSED 127.0.0.1:9"); }));
    const { io } = captureOut({ ...tempHomeEnv(), OMEGA_RELEASE_BASE_URL: "http://127.0.0.1:9" });
    expect(await runUpdateCommand(["--check", "--background"], io, BUNDLE)).toBe(0);
  });

  it("the chat-launch refresh is spawned with the internal --background flag", () => {
    const spawnSpy = makeSpawnSpy();
    const env = { ...tempHomeEnv(), OMEGA_RELEASE_BASE_URL: "https://r.example" };
    maybeShowUpdateNotice(captureOut(env).io, tmpdir(), env, { spawn: spawnSpy, detectMethod: () => BUNDLE });
    expect(spawnSpy.mock.calls[0]![1]).toEqual(expect.arrayContaining(["update", "--check", "--background"]));
  });
});

// W-047: a source checkout with no upstream branch cannot run the check at all, yet exited 0 while an
// unreachable release server or a failed git fetch exits 1 (F-107). Same rule now: 1 for a user-invoked
// run, 0 only for the detached background refresh, and the check is still recorded for the cadence.
describe("W-047 — no upstream branch in a source checkout", () => {
  function repoWithoutUpstream(): string {
    const repo = mkdtempSync(path.join(tmpdir(), "omega-update-no-upstream-exit-"));
    gitQuiet(repo, ["init"]);
    gitQuiet(repo, ["commit", "--allow-empty", "-m", "init"]);
    return repo;
  }

  it("a user-invoked `--check` (and a plain `omega update`) exits 1 and still records the check", async () => {
    const repo = repoWithoutUpstream();
    try {
      const env = tempHomeEnv();
      const { io, text } = captureOut(env);
      expect(await runUpdateCommand(["--check"], io, { kind: "git-checkout", root: repo })).toBe(1);
      expect(text()).toContain("no upstream branch is set");
      expect(readUpdateCheckState(env)?.lastCheck).toEqual(expect.any(Number));
      expect(await runUpdateCommand([], captureOut(env).io, { kind: "git-checkout", root: repo })).toBe(1);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("the detached background refresh (spawned with --background) still exits 0", async () => {
    const repo = repoWithoutUpstream();
    try {
      const { io } = captureOut(tempHomeEnv());
      expect(await runUpdateCommand(["--check", "--background"], io, { kind: "git-checkout", root: repo })).toBe(0);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

// F-058: the no-upstream checkout path never wrote update-check.json, so every chat launch re-spawned
// the check; and the privacy surface said nothing about the automatic network checks.
describe("F-058 — update-check cadence + privacy disclosure", () => {
  it("a no-upstream checkout records the check, so a second launch within the window spawns nothing", async () => {
    const repo = mkdtempSync(path.join(tmpdir(), "omega-update-no-upstream-"));
    try {
      gitQuiet(repo, ["init"]);
      gitQuiet(repo, ["commit", "--allow-empty", "-m", "init"]);
      const env = tempHomeEnv();
      const { io, text } = captureOut(env);
      await runUpdateCommand(["--check"], io, { kind: "git-checkout", root: repo });
      expect(text()).toContain("no upstream branch is set");
      expect(readUpdateCheckState(env)?.lastCheck).toEqual(expect.any(Number));
      const spawnSpy = makeSpawnSpy();
      maybeShowUpdateNotice(captureOut(env).io, repo, env, { spawn: spawnSpy, detectMethod: () => ({ kind: "git-checkout", root: repo }) });
      expect(spawnSpy).not.toHaveBeenCalled();
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("the privacy JSON + text list the update check and model-catalog refresh with their opt-outs", () => {
    const workspaceRoot = mkdtempSync(path.join(tmpdir(), "omega-update-priv-ws-"));
    const env = tempHomeEnv();
    try {
      const input = { io: { stdout: { write: () => true } }, json: true, workspaceRoot, env };
      const parsed = JSON.parse(runPrivacyCommand(input, "/privacy --json").trim()) as {
        privacy: { telemetry: boolean; networkChecks: Array<{ what: string; optOut: string }> };
      };
      // CLI/TUI telemetry is on by default; the JSON reports it next to the network checks.
      expect(parsed.privacy.telemetry).toBe(true);
      const updateCheck = parsed.privacy.networkChecks.find((check) => check.what === "updateCheck");
      expect(updateCheck?.optOut).toContain("OMEGA_NO_UPDATE_CHECK");
      const catalog = parsed.privacy.networkChecks.find((check) => check.what === "modelCatalogRefresh");
      expect(catalog?.optOut).toContain("OMEGA_OFFLINE=1");
      expect(catalog?.optOut).toContain("OMEGA_MODELS_DEV_REFRESH=0");
      const text = runPrivacyCommand({ ...input, json: false }, "/privacy");
      expect(text).toContain("OMEGA_NO_UPDATE_CHECK");
      expect(text).toContain("OMEGA_MODELS_DEV_REFRESH=0");
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });
});
