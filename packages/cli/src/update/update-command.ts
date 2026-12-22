/**
 * `omega update` (U2), the startup notice hook (U1), and install-method awareness (W2-16). The command
 * updates the RUNNING CLI: a source checkout gets fast-forward git pull + rebuild (against the checkout
 * the CLI runs from — never whatever repo the user happens to be standing in); a bundle install
 * self-updates from a self-hosted release server (`omega update --yes`); a Homebrew or global npm install is
 * updated by running that package manager, and a project's own npm copy gets the npm command only
 * (package-manager-update.ts).
 * There is NO default release server: until `OMEGA_RELEASE_BASE_URL` (or `releaseBaseUrl` in
 * `~/.omega/config.json`) names one, the bundle path makes no network request and says so. `--check`
 * reports without mutating and refreshes the per-user cache the startup notice reads
 * (`~/.omega/update-check.json`). Startup shows an INSTANT cached notice and refreshes at most once per
 * 24h in a DETACHED background process (`update --check --background`) so launch never blocks on the
 * network; OMEGA_NO_UPDATE_CHECK turns that refresh off. `omega update rollback` puts back what the last
 * update replaced (bundle-rollback.ts, checkout-rollback.ts).
 */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { spawn } from "node:child_process";
import path from "node:path";
import { hasFlag, writeOut } from "../chat/utils.js";
import type { ChatCommandIo } from "../chat/types.js";
import { behindCount, decideUpdateAction, gitFetch, gitPullFfOnly, hasUpstream, isGitRepo, rebuildCli, repoToplevel, shortSha } from "./git-update.js";
import { cachedUpdateNotice, persistUpdateCheckState, readUpdateCheckState, updateCheckDue, type UpdateCheckState } from "./start-notice.js";
import { checkBundleUpdate, performBundleUpdate, type BundleUpdateOutcome, type BundleUpdatePlan, type BundleUpdateSeams } from "./bundle-update.js";
import { isNewerVersion, releaseSourceProblem, resolveReleaseSource } from "./release-source.js";
import { readInstallerReleaseSource, withInstallerReleaseSource, type InstallerReleaseSource } from "./installer-release-source.js";
import { currentProcessCommand } from "@omega/studio";
import { parseReleaseIdentity } from "../release-identity.js";
import {
  formatReleaseProofUpdateLine,
  loadReleaseProofPack,
  readReleaseMeta,
  verifyReleaseProofPack,
  type ReleaseMeta
} from "../chat/release-proof.js";
import { previousInstallDir, readInstallIdentity, renderBundleRollback, rollbackBundleInstall } from "./bundle-rollback.js";
import { checkoutHead, recordCheckoutUpdate, renderCheckoutRollback, rollbackCheckout } from "./checkout-rollback.js";
import { npmPrefixOf, recordRegistryInstall, renderRegistryRollback, rollbackRegistryInstall } from "./registry-rollback.js";

/** How the RUNNING CLI got onto this machine. */
export type InstallMethod =
  /**
   * The self-updating bundle: install.sh's (`<install dir>/node_modules/@omega/cli/omega.mjs`, beside its
   * `.omega-install-owner` receipt) or an unpacked one. It has no npm identity, so nothing derives an npm
   * command from its thin manifest's workspace name (the `@omega/*` names on npm belong to a third party).
   */
  | { readonly kind: "npm-bundle"; readonly version?: string }
  /**
   * The release package npm installed from a registry (its manifest carries the release identity): npm owns its files.
   * `prefix` is the npm prefix of a global install (`<prefix>/lib/node_modules/<package>`); a copy inside a project's
   * node_modules has none.
   */
  | { readonly kind: "npm-registry"; readonly packageName: string; readonly version?: string; readonly prefix?: string }
  /**
   * Installed by Homebrew into a keg (`<prefix>/Cellar/omega/<version>/`, with Homebrew's install receipt): Homebrew
   * owns its files. `prefix` is the Homebrew prefix whose `bin/brew` manages it.
   */
  | { readonly kind: "homebrew"; readonly formula: string; readonly version?: string; readonly prefix?: string }
  | { readonly kind: "git-checkout"; readonly root: string }
  | { readonly kind: "unknown" };

export interface InstallFacts {
  /** The (realpath-resolved) entry script, e.g. `…/dist/index.js` or `…/omega.mjs`. */
  readonly entryPath?: string;
  /** The package.json found walking up from the entry script, when one exists. */
  readonly nearestPackage?: {
    readonly name?: string;
    readonly version?: string;
    readonly bin?: unknown;
    /** The published name from the manifest's release identity (src/release-identity.ts), when it has one. */
    readonly publishedAs?: string;
  };
  /**
   * True when the package directory holds a valid installer ownership receipt (`.omega-install-owner`
   * beside `node_modules/@omega/cli`, written by `install.sh` or `scripts/install-remote.sh`).
   * An installer-owned bundle self-updates even when the GitHub Releases tarball carries `omegaRelease`.
   */
  readonly ownedByInstaller?: boolean;
  /** Toplevel of the git repo the entry script lives in, when it lives in one. */
  readonly checkoutRoot?: string;
  /** The Homebrew keg the entry lives in, when its receipt is there (package-manager-update.ts homebrewKegOf). */
  readonly homebrewKeg?: HomebrewKeg;
  /** The npm prefix that owns a global registry install (registry-rollback.ts npmPrefixOf); unset for a project's copy. */
  readonly npmGlobalPrefix?: string;
}

/**
 * Classify the install from observed facts. Pure. The bundle is unmistakable: its entry is `omega.mjs`
 * and its thin package.json declares `bin.omega = "./omega.mjs"` (the source checkout's is
 * `./dist/index.js`). Which bundle it is follows a positive signal, never the path: an install owned by
 * `install.sh` / `scripts/install-remote.sh` (`.omega-install-owner` receipt) is always a self-updating
 * bundle — even when a GitHub Releases tarball carries a release identity in its manifest. A keg with
 * Homebrew's install receipt is Homebrew's (HOMEBREW_PREFIX alone says nothing: npm's global prefix is often
 * Homebrew's). Otherwise, only the package scripts/release stages for a registry carries a release identity,
 * so only that one is npm's: global when an npm prefix owns it, else a project's. A checkout is anything
 * whose entry lives inside a git repo.
 */
export function classifyInstall(facts: InstallFacts): InstallMethod {
  const entryBase = facts.entryPath === undefined ? undefined : path.basename(facts.entryPath);
  const bin = facts.nearestPackage?.bin;
  const binOmega = bin !== null && typeof bin === "object" ? (bin as Record<string, unknown>)["omega"] : undefined;
  if (entryBase === "omega.mjs" || entryBase === "omega-launch.cjs" || binOmega === "./omega.mjs" || binOmega === "omega.mjs" || binOmega === "./omega-launch.cjs" || binOmega === "omega-launch.cjs" || facts.ownedByInstaller === true) {
    const version = facts.nearestPackage?.version;
    if (facts.ownedByInstaller !== true && facts.homebrewKeg !== undefined) {
      return { kind: "homebrew", formula: HOMEBREW_FORMULA, ...(version !== undefined ? { version } : {}), prefix: facts.homebrewKeg.prefix };
    }
    const publishedAs = facts.nearestPackage?.publishedAs;
    if (publishedAs !== undefined && facts.ownedByInstaller !== true) {
      const prefix = facts.npmGlobalPrefix;
      return { kind: "npm-registry", packageName: publishedAs, ...(version !== undefined ? { version } : {}), ...(prefix !== undefined ? { prefix } : {}) };
    }
    return { kind: "npm-bundle", ...(version !== undefined ? { version } : {}) };
  }
  if (facts.checkoutRoot !== undefined) {
    return { kind: "git-checkout", root: facts.checkoutRoot };
  }
  return { kind: "unknown" };
}

/** Probe the filesystem/git for {@link classifyInstall} facts. Defensive: any failure → "unknown". */
export function detectInstallMethod(entryPath: string | undefined = process.argv[1]): InstallMethod {
  if (entryPath === undefined || entryPath.length === 0) {
    return { kind: "unknown" };
  }
  let real = entryPath;
  try {
    real = realpathSync(entryPath); // npm global bins are symlinks into the installed package
  } catch { /* keep the raw path */ }
  // POSIX installer wrappers live at <install>/node_modules/.bin/omega; resolve back to the entry.
  real = resolveInstallerBinEntry(real);
  const dir = path.dirname(real);
  const foundPackage = readNearestPackageInfo(dir);
  const ownedByInstaller = foundPackage !== undefined && installOwnerVerdict(foundPackage.packageDir).ok;
  const checkoutRoot = isGitRepo(dir) ? repoToplevel(dir) : undefined;
  const homebrewKeg = homebrewKegOf(real);
  const publishedAs = foundPackage?.manifest.publishedAs;
  const npmGlobalPrefix = foundPackage !== undefined && publishedAs !== undefined ? npmPrefixOf(foundPackage.packageDir, publishedAs) : undefined;
  return classifyInstall({
    entryPath: real,
    ...(foundPackage !== undefined ? { nearestPackage: foundPackage.manifest } : {}),
    ...(ownedByInstaller ? { ownedByInstaller: true } : {}),
    ...(checkoutRoot !== undefined ? { checkoutRoot } : {}),
    ...(homebrewKeg !== undefined ? { homebrewKeg } : {}),
    ...(npmGlobalPrefix !== undefined ? { npmGlobalPrefix } : {})
  });
}

function readNearestPackageInfo(startDir: string): { readonly packageDir: string; readonly manifest: NonNullable<InstallFacts["nearestPackage"]> } | undefined {
  let dir = startDir;
  for (let hop = 0; hop < 4; hop += 1) {
    const candidate = path.join(dir, "package.json");
    if (existsSync(candidate)) {
      try {
        const parsed = JSON.parse(readFileSync(candidate, "utf8")) as Record<string, unknown>;
        const publishedAs = parseReleaseIdentity(parsed)?.name;
        return {
          packageDir: dir,
          manifest: {
            ...(typeof parsed["name"] === "string" ? { name: parsed["name"] } : {}),
            ...(typeof parsed["version"] === "string" ? { version: parsed["version"] } : {}),
            ...(parsed["bin"] !== undefined ? { bin: parsed["bin"] } : {}),
            ...(publishedAs !== undefined ? { publishedAs } : {})
          }
        };
      } catch {
        return undefined;
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      break;
    }
    dir = parent;
  }
  return undefined;
}

function readNearestPackageJson(startDir: string): InstallFacts["nearestPackage"] | undefined {
  return readNearestPackageInfo(startDir)?.manifest;
}

/** The install-matched update instruction. Pure — this exact copy is what the command prints. */
export function updateInstructionFor(method: InstallMethod): string {
  switch (method.kind) {
    case "npm-bundle": {
      const version = method.version !== undefined ? ` ${method.version}` : "";
      // No npm command: this bundle has no npm identity (its thin manifest's workspace name is a
      // third party's on npm). The real route is the self-hosted release server this command talks to.
      return `omega update — installed as a self-updating bundle (omega${version}); it updates from your release server, not from a package registry.\n  update with: \`omega update --yes\` (downloads + verifies the latest release from the release server).\n`;
    }
    case "npm-registry": {
      const version = method.version !== undefined ? ` ${method.version}` : "";
      return method.prefix === undefined
        ? packageManagerAdvice(method)
        : `omega update — installed globally by npm (${method.packageName}${version}); npm manages these files.\n  update with: \`omega update\` (it runs \`npm install -g ${method.packageName}@latest\` for the npm prefix ${method.prefix}).\n`;
    }
    case "homebrew": {
      const version = method.version !== undefined ? ` ${method.version}` : "";
      return method.prefix === undefined
        ? packageManagerAdvice(method)
        : `omega update — installed by Homebrew (${method.formula}${version}); Homebrew manages these files.\n  update with: \`omega update\` (it runs \`brew update\`, then \`brew upgrade ${method.formula}\`).\n`;
    }
    case "git-checkout":
      return `omega update — the running CLI is a source checkout at ${method.root}.\n  update with: \`omega update\` (pulls + rebuilds that checkout) or git -C ${method.root} pull --ff-only, then pnpm --filter @omega/cli build.\n`;
    case "unknown":
      return "omega update — couldn't determine how this CLI was installed. Update it the way it was installed (source checkout: git pull + rebuild · install.sh: `omega update --yes` · a package registry: npm, with the package name it was installed as).\n";
  }
}

/** Test seams for {@link runUpdateCommand}; production uses the real rebuild. */
export interface UpdateCommandSeams {
  /** Rebuild a source checkout's CLI after its commit changed (default: `pnpm --filter @omega/cli build`, git-update.ts). */
  readonly rebuildCli?: (repoRoot: string) => boolean;
  /** A module of the running install (default: omega's own module): a bundle rollback starts only the copy kept beside its package. */
  readonly installAnchor?: string | URL;
  /** The directory of the running registry package (default: found from the running entry script). */
  readonly registryPackageRoot?: string;
  /** Override the bundle install directory (test seam for auto-update / bundle swap). */
  readonly installDir?: string;
  /** Override bundle update seams (fetch, sha256, swap, owner check) in tests. */
  readonly bundleSeams?: BundleUpdateSeams;
  /** Resolves true once the session that started a detached refresh exits. */
  readonly waitForLauncherExit?: () => Promise<boolean>;
  /** Pids of other sessions using a standalone bundle; undefined means the process table was unreadable. */
  readonly otherBundleProcesses?: (installDir: string) => readonly number[] | undefined;
  /** Override latest-version lookup for npm-registry and homebrew in tests. */
  readonly fetchLatestVersion?: PackageManagerSeams["fetchLatestVersion"];
  /** Override the Homebrew and npm runs and probes (package-manager-update.ts) in tests. */
  readonly packageManager?: PackageManagerSeams;
}

/** The npm prefix that owns the running registry install, when it is a global one. */
function registryPrefix(method: Extract<InstallMethod, { kind: "npm-registry" }>, seams: UpdateCommandSeams): string | undefined {
  if (seams.registryPackageRoot === undefined && method.prefix !== undefined) return method.prefix;
  const root = seams.registryPackageRoot ?? packageDirOf(process.argv[1]);
  return root === undefined ? undefined : npmPrefixOf(root, method.packageName);
}

function packageDirOf(entry: string | undefined): string | undefined {
  if (entry === undefined || entry.length === 0) return undefined;
  try {
    let dir = path.dirname(realpathSync(entry));
    for (let hop = 0; hop < 4; hop += 1) {
      if (existsSync(path.join(dir, "package.json"))) return dir;
      dir = path.dirname(dir);
    }
  } catch {
    /* not a readable entry */
  }
  return undefined;
}

export async function runUpdateCommand(
  args: readonly string[],
  io: ChatCommandIo = {},
  /** Test seam; production detects from the running entry script. */
  method: InstallMethod = detectInstallMethod(),
  seams: UpdateCommandSeams = {}
): Promise<number> {
  const env = io.env ?? process.env;
  if (args[0] === "rollback") {
    return await runRollbackCommand({ args, io, env, method, seams });
  }
  const ALLOWED_UPDATE_FLAGS = new Set(["--check", "--yes", "-y", BACKGROUND_REFRESH_FLAG, AUTO_UPDATE_FLAG]);
  const unknownArg = args.find((arg) => !ALLOWED_UPDATE_FLAGS.has(arg));
  if (unknownArg !== undefined) {
    writeOut(io, `omega update — unknown option: ${unknownArg} (supported: --check, --yes, rollback)\n`);
    return 2;
  }
  if (isOfflineMode(env)) {
    // Every route below starts with a request (the release server, a registry, a tap, a git remote).
    const automatic = hasFlag(args, BACKGROUND_REFRESH_FLAG) || hasFlag(args, AUTO_UPDATE_FLAG);
    if (!hasFlag(args, BACKGROUND_REFRESH_FLAG)) {
      writeOut(io, "omega update — offline mode is on (OMEGA_OFFLINE), so nothing was requested or changed. Unset OMEGA_OFFLINE, then re-run.\n");
    }
    return automatic ? 0 : 1;
  }
  if (method.kind !== "git-checkout" && !hasFlag(args, BACKGROUND_REFRESH_FLAG) && !hasFlag(args, AUTO_UPDATE_FLAG)) {
    const unknown = unknownAutoUpdateSetting(env, readAutoUpdateConfig(env));
    if (unknown !== undefined) writeOut(io, `omega update — automatic updates are off: ${unknown}.\n`);
  }
  if (method.kind === "npm-registry" || method.kind === "homebrew") {
    const lookup = seams.fetchLatestVersion;
    const pmSeams: PackageManagerSeams = { ...(lookup !== undefined ? { fetchLatestVersion: lookup } : {}), ...seams.packageManager };
    return await runPackageManagerUpdate({ args, io, env, method, seams: pmSeams });
  }
  const checkOnly = hasFlag(args, "--check");
  // INTERNAL: the detached chat-launch refresh (maybeShowUpdateNotice) is spawned with this flag. Nobody
  // reads its exit code, so a server it could not reach is not an error there; a user-invoked check is.
  const background = hasFlag(args, BACKGROUND_REFRESH_FLAG);
  const autoUpdate = hasFlag(args, AUTO_UPDATE_FLAG);

  if (method.kind !== "git-checkout") {
    // npm bundle / unknown: self-update from the owner's self-hosted release URL or GitHub Releases (NOT a registry).
    return await runBundleUpdate({ method, args, io, env, checkOnly, background, autoUpdate, seams });
  }

  const gitCheckOnly = checkOnly || (background && autoUpdate);

  const repoDir = method.root;
  if (!hasUpstream(repoDir)) {
    writeOut(io, "omega update — no upstream branch is set (e.g. `git branch --set-upstream-to=origin/<branch>`).\n");
    // Record the check so the startup refresh keeps its 24h cadence instead of re-spawning every launch.
    persistUpdateCheckState({ lastCheck: Date.now() }, env);
    // With no upstream there is nothing to compare against, so the check (or update) did not run: exit 1,
    // as a failed fetch or an unreachable release server does, except for the detached background refresh,
    // whose exit code nobody reads.
    return background ? 0 : 1;
  }

  writeOut(io, "omega update — checking for updates…\n");
  if (!gitFetch(repoDir)) {
    // A failed fetch means `behind` below is measured against a STALE upstream ref — reporting
    // "already up to date" off it is exactly the lie this command exists to prevent. Say the check
    // itself couldn't complete instead (and don't touch the notice cache with a verdict we don't have).
    writeOut(io, "  ✗ couldn't check for updates — the git fetch failed (offline? no access to the remote?). Re-run when the network is back.\n");
    return 1;
  }
  const action = decideUpdateAction({ isGitRepo: true, hasUpstream: true, behind: behindCount(repoDir) });

  if (action.kind === "up-to-date") {
    persistUpdateCheckState({ lastCheck: Date.now(), behind: 0 }, env);
    writeOut(io, "  ✓ already up to date.\n");
    printReleaseProofVerdict(io);
    return 0;
  }
  if (action.kind !== "behind") {
    return 0;
  }

  persistUpdateCheckState({ lastCheck: Date.now(), behind: action.behind }, env);
  writeOut(io, `  ↑ ${action.behind} commit${action.behind === 1 ? "" : "s"} behind upstream.\n`);
  if (gitCheckOnly) {
    writeOut(io, "  run `omega update` (without --check) to pull + rebuild.\n");
    return 0;
  }

  const before = shortSha(repoDir);
  const from = checkoutHead(repoDir);
  writeOut(io, "  pulling (fast-forward only)…\n");
  if (!gitPullFfOnly(repoDir)) {
    writeOut(io, "  ✗ `git pull --ff-only` failed — likely local changes or a diverged branch. Resolve manually, then re-run.\n");
    return 1;
  }
  const recorded = recordCheckoutUpdate(repoDir, from); // what `omega update rollback` undoes
  writeOut(io, "  rebuilding…\n");
  const built = (seams.rebuildCli ?? rebuildCli)(repoDir);
  persistUpdateCheckState({ lastCheck: Date.now(), behind: 0 }, env);
  const after = shortSha(repoDir);
  writeOut(io, `  ✓ updated ${before} → ${after}${built ? "." : " — rebuild had issues; run `pnpm --filter @omega/cli build`."}\n`);
  if (recorded) {
    writeOut(io, `  \`omega update rollback\` moves it back to ${before}.\n`);
  }
  printReleaseProofVerdict(io);
  return 0;
}

// ── Bundle / unknown self-update (self-hosted URL model) ───────────────────────────────

/** The internal flag the detached chat-launch refresh is spawned with (see {@link maybeShowUpdateNotice}). */
const BACKGROUND_REFRESH_FLAG = "--background";
/** Opt-outable automatic self-update flag (`omega update --auto [--background]`). */
const AUTO_UPDATE_FLAG = "--auto";

/**
 * Printed (with no network request) when a bundle/unknown install has no release server configured.
 * There is deliberately no default server: see DEFAULT_RELEASE_BASE_URL in release-source.ts.
 */
const NO_RELEASE_SERVER_MESSAGE =
  "omega update — no release server is configured, so there is nothing to check (no network request was made).\n" +
  "  if installed from a local checkout with `./install.sh`, update via `git pull && ./install.sh` (or switch to the GitHub Releases installer: `curl -fsSL https://raw.githubusercontent.com/future-agi/omega/main/scripts/install-remote.sh | sh -s -- --github`).\n" +
  "  or set OMEGA_RELEASE_BASE_URL (or \"releaseBaseUrl\" in ~/.omega/config.json) to your release host's base URL, then re-run.\n";

/** Was `--yes`/`-y` passed (the confirm gate that lets a bundle update actually download + swap)? */
function confirmedYes(args: readonly string[]): boolean {
  return hasFlag(args, "--yes") || hasFlag(args, "-y");
}

/**
 * The version of the RUNNING install. For an npm-bundle we already classified the thin package.json;
 * for `unknown`, fall back to reading the nearest package.json off the entry script. Undefined only when
 * neither is available (then we can't compare and say so honestly rather than invent a version).
 */
function currentInstalledVersion(method: InstallMethod): string | undefined {
  if (method.kind === "npm-bundle") {
    return method.version;
  }
  const entry = process.argv[1];
  if (entry === undefined || entry.length === 0) {
    return undefined;
  }
  let real = entry;
  try {
    real = realpathSync(entry);
  } catch {
    /* keep the raw path */
  }
  return readNearestPackageJson(path.dirname(real))?.version;
}

/** The install directory to swap: the dir holding the running bundle entry (omega-launch.cjs/omega.mjs). */
function bundleInstallDir(): string | undefined {
  const entry = process.argv[1];
  if (entry === undefined || entry.length === 0) {
    return undefined;
  }
  try {
    return path.dirname(realpathSync(entry));
  } catch {
    return path.dirname(entry);
  }
}

/**
 * `omega update` for a bundle/unknown install. Reads the configured server's `latest.json` over HTTP,
 * compares versions, and — only behind `--yes` and only after the sha256 verifies — downloads + atomically
 * swaps the install. `--check` reports the real remote version and refreshes the per-user cache the startup
 * notice reads. With no release server configured it makes no request and exits 1. A server it cannot
 * reach exits 1 for a user-invoked run and 0 for the detached background refresh. It never crashes a launch.
 */
async function runBundleUpdate(input: {
  readonly method: InstallMethod;
  readonly args: readonly string[];
  readonly io: ChatCommandIo;
  readonly env: NodeJS.ProcessEnv;
  readonly checkOnly: boolean;
  readonly background: boolean;
  readonly autoUpdate: boolean;
  readonly seams: UpdateCommandSeams;
}): Promise<number> {
  const { method, args, io, checkOnly, background, autoUpdate, seams } = input;
  const resolvedInstallDir = seams.installDir ?? bundleInstallDir();
  if (autoUpdate) {
    const offReason = autoUpdateOffReason(input.env, readAutoUpdateConfig(input.env));
    if (offReason !== undefined) {
      if (!background) {
        writeOut(io, `omega update — automatic updates are disabled: ${offReason}.\n`);
      }
      return 0;
    }
    if (method.kind !== "npm-bundle") {
      if (!background) {
        writeOut(io, "omega update — --auto applies only to standalone bundle installs.\n");
      }
      return 0;
    }
  }
  const problem = releaseSourceProblem(input.env);
  if (problem !== undefined) {
    if (!background) {
      writeOut(io, `omega update — ${problem}, so nothing was checked or changed.\n  Correct it or remove it, then re-run.\n`);
    }
    persistUpdateCheckState(withSkipped({ lastCheck: Date.now() }, input.env), input.env); // cadence honored
    return background ? 0 : 1;
  }
  // The environment and ~/.omega/config.json win; otherwise the server the installer recorded beside its
  // install (installer-release-source.ts), read only for an install whose receipt the update accepts.
  const env = withInstallerReleaseSource(input.env, resolvedInstallDir);
  const source = resolveReleaseSource(env);
  if (source.baseUrl.length === 0) {
    if (!background) {
      writeOut(io, NO_RELEASE_SERVER_MESSAGE);
    }
    persistUpdateCheckState(withSkipped({ lastCheck: Date.now() }, env), env); // cadence honored; no false notice
    return background ? 0 : 1;
  }
  const currentVersion = currentInstalledVersion(method);

  if (currentVersion === undefined) {
    // Can't determine what we're running → can't compare. Stay honest; still point at the install route.
    if (!background) {
      writeOut(io, updateInstructionFor(method));
      writeOut(io, `  release source: ${source.baseUrl} (channel ${source.channel}). set OMEGA_RELEASE_BASE_URL or ~/.omega/config.json to change it.\n`);
    }
    persistUpdateCheckState(withSkipped({ lastCheck: Date.now() }, env), env);
    if (!background) {
      printReleaseProofVerdict(io);
    }
    return 0;
  }

  // Automatic background self-update: runs for explicit `--auto` (when not opted out) AND for owned
  // standalone bundles during the detached `--check --background` launch refresh (unless opted out via
  // OMEGA_NO_AUTO_UPDATE=1 / OMEGA_AUTO_UPDATE=0 / OMEGA_NO_UPDATE_CHECK=1 / config autoUpdate:false).
  const updatesItself =
    method.kind === "npm-bundle" &&
    !isAutoUpdateDisabled(env, readAutoUpdateConfig(env)) &&
    resolvedInstallDir !== undefined &&
    (seams.bundleSeams?.checkInstallOwner ?? installOwnerVerdict)(resolvedInstallDir).ok;
  if (autoUpdate || (checkOnly && background && updatesItself)) {
    return await runAutoBundleUpdate({
      currentVersion,
      installDir: resolvedInstallDir,
      env,
      io,
      background,
      ...(seams.bundleSeams !== undefined ? { bundleSeams: seams.bundleSeams } : {}),
      ...(seams.waitForLauncherExit !== undefined ? { waitForLauncherExit: seams.waitForLauncherExit } : {}),
      ...(seams.otherBundleProcesses !== undefined ? { otherBundleProcesses: seams.otherBundleProcesses } : {})
    });
  }

  // --check (and the detached refresh when auto-update is opted out): read-only probe, persist cache, never swaps.
  if (checkOnly || !confirmedYes(args)) {
    const result = await checkBundleUpdate({
      currentVersion,
      env,
      ...(seams.bundleSeams !== undefined ? { seams: seams.bundleSeams } : {})
    });
    if (result.kind === "error") {
      if (!background) {
        writeOut(io, `omega update — ✗ ${maskEchoedSpan(result.reason)}\n`);
      }
      persistUpdateCheckState(withSkipped({ lastCheck: Date.now() }, env), env); // cadence honored; no false notice
      // The check itself did not complete: say so in the exit code (as the git path does on a failed
      // fetch), except for the detached refresh, whose exit code nobody reads.
      return background ? 0 : 1;
    }
    const updateAvailable = result.plan.kind === "update-available";
    persistUpdateCheckState(
      // A check must not forget the version a rollback left, or the next background update brings it back.
      withSkipped({ lastCheck: Date.now(), latestVersion: result.remoteVersion, updateAvailable }, env),
      env
    );
    if (!background) {
      // What the next chat launch does (selectBackgroundUpdateArgs): it starts the refresh only for a server the user named, or on opt-in.
      const installsLater =
        updatesItself &&
        (resolveReleaseSource(input.env).baseUrl.length > 0 || isAutoUpdateExplicitlyEnabled(env, readAutoUpdateConfig(env))) &&
        readUpdateCheckState(env)?.skippedVersion !== result.remoteVersion;
      writeOut(io, renderBundleCheckLine(result.plan, result.remoteVersion, currentVersion, source.baseUrl, installsLater));
      printReleaseProofVerdict(io);
    }
    return result.plan.kind === "node-too-old" ? (background ? 0 : 1) : 0;
  }

  // `omega update --yes`: do the real download + verify + atomic swap.
  const installDir = resolvedInstallDir;
  if (installDir === undefined) {
    writeOut(io, "omega update — couldn't locate the running install directory to swap. Reinstall via the installer instead.\n");
    return 1;
  }
  writeOut(io, `omega update — checking ${source.baseUrl} (channel ${source.channel})…\n`);
  const outcome = await underUpdateLock(env, () =>
    performBundleUpdate({
      currentVersion,
      installDir,
      confirmed: true,
      env,
      ...(seams.bundleSeams !== undefined ? { seams: seams.bundleSeams } : {})
    })
  );
  if (outcome === undefined) {
    writeOut(io, anotherUpdateRunning(env, "omega update --yes"));
    return 1;
  }
  const checked: UpdateCheckState = { lastCheck: Date.now(), ...cacheFromOutcome(outcome) };
  persistUpdateCheckState(outcome.kind === "swapped" ? checked : withSkipped(checked, env), env);
  const [line, code] = renderBundleOutcome(outcome);
  writeOut(io, line);
  if (outcome.kind === "swapped") {
    writeOut(io, renderKeptLine(outcome, previousInstallDir(installDir)));
    printReleaseProofVerdict(io);
  }
  return code;
}

/**
 * Run a swap the user asked for while no other update or rollback runs (the background update takes the same lock);
 * undefined when another one holds the lock. A home where no lock can be made must not stop the user's own update.
 */
async function underUpdateLock<T>(env: NodeJS.ProcessEnv, swap: () => Promise<T>): Promise<T | undefined> {
  const locked = await withAutoUpdateLock(env, swap);
  if (locked.acquired) return locked.value;
  return locked.unavailable === undefined ? undefined : await swap();
}

function anotherUpdateRunning(env: NodeJS.ProcessEnv, command: string): string {
  return `  ✗ another omega update is running (${autoUpdateLockPath(env)}); nothing was changed. Run \`${command}\` again when it finishes.\n`;
}

/**
 * After a swap: where the replaced release is kept for `omega update rollback`, or, when it is not there
 * (the swap helper could not keep it), that rollback has nothing to put back, with the helper's reason.
 */
function renderKeptLine(outcome: Extract<BundleUpdateOutcome, { kind: "swapped" }>, keptDir: string): string {
  if (readInstallIdentity(keptDir)?.version === outcome.fromVersion) {
    return `  kept omega ${outcome.fromVersion} at ${keptDir}; \`omega update rollback\` puts it back.\n`;
  }
  const reasons = (outcome.warnings ?? []).map((warning) => `    ${warning}\n`).join("");
  return `  ! omega ${outcome.fromVersion} could not be kept at ${keptDir}, so \`omega update rollback\` has nothing to put back.\n${reasons}`;
}

/**
 * The one-line `--check` status for a bundle install, from the version/Node plan. Pure so the exact copy
 * is testable. `remoteVersion` is the manifest's version (uniform across plan kinds). `installsLater`: the
 * background update will install it without being asked.
 */
export function renderBundleCheckLine(plan: BundleUpdatePlan, remoteVersion: string, currentVersion: string, baseUrl: string, installsLater = false): string {
  switch (plan.kind) {
    case "up-to-date":
      return `omega update — ✓ already up to date (omega ${currentVersion}). release source: ${baseUrl}\n`;
    case "node-too-old":
      return `omega update — ↑ omega ${remoteVersion} is available but needs Node >= ${plan.requiredNode} (you have ${plan.haveNode}). Update Node, then re-run \`omega update --yes\`.\n`;
    case "update-available":
      return (
        `omega update — ↑ omega ${remoteVersion} is available (you have ${currentVersion}).\n` +
        "  run `omega update --yes` to download + install (verified by sha256).\n" +
        (installsLater ? "  if you do nothing, omega installs it by itself after an `omega chat` session closes, within a day or so. OMEGA_NO_AUTO_UPDATE=1 turns that off.\n" : "")
      );
  }
}

/** The terminal message + exit code for a download/verify/swap outcome. Pure. */
export function renderBundleOutcome(outcome: BundleUpdateOutcome): readonly [string, number] {
  switch (outcome.kind) {
    case "up-to-date":
      return [`  ✓ already up to date (omega ${outcome.currentVersion}).\n`, 0];
    case "node-too-old":
      return [
        `  ↑ omega ${outcome.remoteVersion} needs Node >= ${outcome.requiredNode} (you have ${outcome.haveNode}). Update Node, then re-run.\n`,
        1
      ];
    case "needs-confirm":
      return [`  ↑ omega ${outcome.manifest.version} available — re-run with --yes to install.\n`, 0];
    case "sha-mismatch":
      return [
        `  ✗ refused to install: the download's sha256 (${outcome.actual.slice(0, 12)}…) does not match the published digest (${outcome.expected.slice(0, 12)}…). Nothing was changed.\n`,
        1
      ];
    case "error":
      return [`  ✗ update failed: ${outcome.reason}\n`, 1];
    case "swapped":
      return [`  ✓ updated omega ${outcome.fromVersion} → ${outcome.toVersion}.\n`, 0];
  }
}

/** Derive the notice-cache fields (latestVersion/updateAvailable) from a swap outcome. Pure. */
export function cacheFromOutcome(outcome: BundleUpdateOutcome): Pick<UpdateCheckState, "latestVersion" | "updateAvailable"> {
  switch (outcome.kind) {
    case "up-to-date":
      return { latestVersion: outcome.remoteVersion, updateAvailable: false };
    case "node-too-old":
      return { latestVersion: outcome.remoteVersion, updateAvailable: true };
    case "needs-confirm":
      return { latestVersion: outcome.manifest.version, updateAvailable: true };
    case "swapped":
      return { latestVersion: outcome.toVersion, updateAvailable: false };
    default:
      return {};
  }
}

/**
 * Load + offline-verify the release proof pack the RUNNING install ships and print a one-line verdict
 * (silent when no pack ships). Verifying the shipped pack must never break the update command, so any
 * failure is swallowed.
 */
function printReleaseProofVerdict(io: ChatCommandIo): void {
  try {
    const loaded = loadReleaseProofPack();
    const line = formatReleaseProofUpdateLine(loaded !== undefined ? verifyReleaseProofPack(loaded.bundle) : undefined);
    if (line !== undefined) {
      writeOut(io, `${line}\n`);
    }
  } catch {
    /* the shipped-pack check is best-effort */
  }
}

// ── Rollback (one step back to what the last update replaced) ─────────────────────────────

/**
 * What `omega update rollback` does, decided from the install method. install.sh's bundle and a source
 * checkout undo the last update themselves (bundle-rollback.ts, checkout-rollback.ts). npm owns a registry
 * install's files, so for it the command names the npm command, with the prior version only when the
 * shipped release proof pack records one: it never guesses a version.
 */
export type RollbackPlan =
  | { readonly kind: "npm-command"; readonly packageName: string; readonly priorVersion: string }
  | { readonly kind: "unknown-prior"; readonly method: "npm-registry"; readonly packageName: string }
  /**
   * install.sh's bundle: swap back the copy `omega update --yes` kept, never an npm command (it has no npm
   * identity). `installer` is the release server the release installer recorded beside the install, when it made it.
   */
  | { readonly kind: "kept-install"; readonly installer?: InstallerReleaseSource }
  /** A source checkout: move its branch back to the commit the last `omega update` pulled from. */
  | { readonly kind: "checkout-record"; readonly root: string }
  | { readonly kind: "homebrew-command"; readonly formula: string }
  | { readonly kind: "unsupported" };

/** Decide the rollback route. Pure. */
export function decideRollback(method: InstallMethod, meta: ReleaseMeta | undefined, installer?: InstallerReleaseSource): RollbackPlan {
  if (method.kind === "npm-registry") {
    const prior = meta?.priorVersion?.trim();
    return prior !== undefined && prior.length > 0
      ? { kind: "npm-command", packageName: method.packageName, priorVersion: prior }
      : { kind: "unknown-prior", method: "npm-registry", packageName: method.packageName };
  }
  if (method.kind === "npm-bundle") {
    return installer === undefined ? { kind: "kept-install" } : { kind: "kept-install", installer };
  }
  if (method.kind === "homebrew") {
    return { kind: "homebrew-command", formula: method.formula };
  }
  if (method.kind === "git-checkout") {
    return { kind: "checkout-record", root: method.root };
  }
  return { kind: "unsupported" };
}

/**
 * The exact copy `omega update rollback` prints for a plan. Pure. For the two routes that roll back by
 * themselves it is the line printed after "nothing to roll back to": how to get another version by hand.
 */
export function formatRollbackInstruction(plan: RollbackPlan): string {
  switch (plan.kind) {
    case "npm-command":
      return `omega rollback — roll back to the prior release ${plan.priorVersion}.\n  run: npm i -g ${plan.packageName}@${plan.priorVersion}\n`;
    case "unknown-prior":
      // Name only the package this CLI was installed as: the @omega/* names on the public registry
      // belong to a third party, so a hard-coded name here would send the reader to a stranger's package.
      return `omega rollback — the shipped release proof pack records no prior version, so there's nothing to roll back to automatically. Install a specific version explicitly (npm i -g ${plan.packageName}@<version>).\n`;
    case "kept-install":
      return plan.installer !== undefined
        ? `  To install a specific version, run \`${installerCommand(plan.installer, "<version>")}\`.\n`
        : "  To install a specific version, check out that release in the Omega checkout you installed from and run `sh install.sh` again.\n";
    case "homebrew-command":
      return `omega rollback — Homebrew manages these files. Reinstall or pin a prior version with Homebrew (e.g. \`brew reinstall ${plan.formula}\`).\n`;
    case "checkout-record":
      return `  To go back to an earlier commit, check it out and rebuild: git -C ${plan.root} checkout <commit>, then pnpm install && pnpm build.\n`;
    case "unsupported":
      return "omega rollback — couldn't determine how this CLI was installed, so automatic rollback isn't available. Reinstall the prior version the way you installed it.\n";
  }
}

/** The release installer's command for one version, from the server (and channel) it recorded. */
function installerCommand(source: InstallerReleaseSource, version: string): string {
  if (source.channel === "github") {
    return `curl -fsSL https://raw.githubusercontent.com/future-agi/omega/main/scripts/install-remote.sh | sh -s -- --github --version ${version}`;
  }
  const channel = source.channel === "stable" ? "" : ` --channel ${source.channel}`;
  return `curl -fsSL ${source.baseUrl}/install.sh | sh -s -- --version ${version}${channel}`;
}

/**
 * `omega update rollback`. A source checkout moves its branch back and rebuilds; install.sh's bundle swaps the
 * kept copy back in; either way the startup-notice cache is rewritten to what is true afterwards. A registry
 * install, or one omega cannot classify, gets the instruction only.
 */
async function runRollbackCommand(input: {
  readonly args: readonly string[];
  readonly io: ChatCommandIo;
  readonly env: NodeJS.ProcessEnv;
  readonly method: InstallMethod;
  readonly seams: UpdateCommandSeams;
}): Promise<number> {
  const { io, env, method, seams } = input;
  const installDir = method.kind === "npm-bundle" ? (seams.installDir ?? bundleInstallDir()) : undefined;
  const loaded = method.kind === "npm-registry" ? loadReleaseProofPack() : undefined;
  const meta = loaded !== undefined ? readReleaseMeta(loaded.bundle) : undefined;
  const plan = decideRollback(method, meta, installDir === undefined ? undefined : readInstallerReleaseSource(installDir));

  if (plan.kind === "checkout-record") {
    const outcome = rollbackCheckout(plan.root, seams.rebuildCli ?? rebuildCli);
    if (outcome.kind === "rolled-back") {
      persistUpdateCheckState({ lastCheck: Date.now(), behind: behindCount(plan.root) }, env);
    }
    const [text, code] = renderCheckoutRollback(outcome, formatRollbackInstruction(plan));
    writeOut(io, text);
    return code;
  }
  if (plan.kind === "kept-install") {
    if (installDir === undefined) {
      writeOut(io, "omega update rollback — couldn't locate the running install directory, so there is nothing to roll back.\n");
      return 1;
    }
    const outcome = await underUpdateLock(env, async () => rollbackBundleInstall(installDir, seams.installAnchor === undefined ? {} : { anchor: seams.installAnchor }));
    if (outcome === undefined) {
      writeOut(io, `omega update rollback:\n${anotherUpdateRunning(env, "omega update rollback")}`);
      return 1;
    }
    if (outcome.kind === "rolled-back") {
      // Rolled back from a newer release: keep showing the notice, but record skippedVersion so
      // automatic background updates do not silently reinstall the version the user just reverted.
      persistUpdateCheckState(
        isNewerVersion(outcome.toVersion, outcome.fromVersion)
          ? { lastCheck: Date.now(), latestVersion: outcome.fromVersion, updateAvailable: true, skippedVersion: outcome.fromVersion }
          : {},
        env
      );
    }
    const [text, code] = renderBundleRollback(outcome, formatRollbackInstruction(plan));
    writeOut(io, text);
    return code;
  }
  if (method.kind === "npm-registry") {
    const prefix = registryPrefix(method, seams);
    if (prefix !== undefined) {
      const outcome = await rollbackRegistryInstall({ env, packageName: method.packageName, runningVersion: method.version, prefix, yes: confirmedYes(input.args), ...(seams.packageManager === undefined ? {} : { seams: seams.packageManager }) });
      if (outcome.kind !== "nothing-recorded" || plan.kind !== "npm-command") {
        const [text, code] = renderRegistryRollback(outcome, method.packageName);
        writeOut(io, text);
        if (outcome.kind === "rolled-back" && method.version !== undefined) {
          // skippedVersion: the background npm update must not reinstall the version the user just left.
          persistUpdateCheckState({ lastCheck: Date.now(), latestVersion: method.version, updateAvailable: true, skippedVersion: method.version, installedBy: "npm" }, env);
        }
        return code;
      }
    }
  }
  writeOut(io, formatRollbackInstruction(plan));
  if (plan.kind === "npm-command" && confirmedYes(input.args)) {
    // --yes asked for a rollback and none ran: `omega update` recorded nothing for this install.
    writeOut(io, "  nothing was run: `omega update` has not recorded an earlier version for this install.\n");
    return 1;
  }
  return plan.kind === "npm-command" ? 0 : 1;
}

/**
 * Startup hook: print the instant cached update notice (no network, per-user cache), and if a refresh is
 * due (24h cadence), kick off a DETACHED `omega update --check --background` so the cache is fresh next
 * launch — never blocking this one. A source checkout's refresh runs `git fetch` against that checkout's
 * own remote; a bundle/unknown install refreshes only when a release server is configured (there is no
 * default), and otherwise nothing is spawned; a Homebrew or npm install refreshes only for a person at a
 * terminal outside CI, because for a global npm install the refresh may update it. Opt out with
 * OMEGA_NO_UPDATE_CHECK (any non-empty value); OMEGA_OFFLINE turns it off for every kind of install too.
 */
export function maybeShowUpdateNotice(
  io: ChatCommandIo,
  cwd: string,
  env: NodeJS.ProcessEnv,
  /** Test seams; production spawns the real detached child and detects the running install. */
  seams: {
    readonly spawn?: (command: string, args: readonly string[], options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv }) => { unref(): void };
    readonly detectMethod?: () => InstallMethod;
    /** A person at a terminal (default: stdin and stdout are TTYs). Homebrew and npm installs refresh only then. */
    readonly interactive?: boolean;
  } = {}
): void {
  if ((env.OMEGA_NO_UPDATE_CHECK ?? "").length > 0) {
    return;
  }
  if (isOfflineMode(env)) {
    return; // no refresh, and no notice to run a command that offline mode refuses
  }
  const state = readUpdateCheckState(env);
  const notice = cachedUpdateNotice(state);
  if (notice !== undefined) {
    writeOut(io, `${notice}\n`);
    if (state?.installedBy !== undefined && state.autoUpdatedTo !== undefined) {
      // A package manager's background update is announced once, on the next launch.
      const { autoUpdatedFrom: _from, autoUpdatedTo: _to, ...rest } = state;
      persistUpdateCheckState(rest, env);
    }
  }
  if (updateCheckDue(state, Date.now())) {
    const entry = process.argv[1];
    let detected: InstallMethod | undefined;
    const detectMethod = (): InstallMethod => (detected ??= (seams.detectMethod ?? (() => detectInstallMethod(entry)))());
    if (entry !== undefined && entry.length > 0) {
      const interactive = seams.interactive ?? (process.stdin.isTTY === true && process.stdout.isTTY === true);
      const childCommand = selectBackgroundUpdateArgs(env, detectMethod, interactive);
      if (childCommand !== undefined) {
        try {
          const spawnChild =
            seams.spawn ??
            ((command: string, childArgs: readonly string[], options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv }) =>
              spawn(command, [...childArgs], { cwd: options.cwd, detached: true, stdio: "ignore", env: options.env }));
          // This same program again (module-scope.ts), never a script found anywhere else.
          const again = currentProcessCommand(childCommand);
          const child = spawnChild(again.command, again.args, { cwd, env });
          child.unref();
        } catch {
          /* background refresh is best-effort */
        }
      }
    }
  }
}

/**
 * Decide which detached background update command to spawn on `omega chat` launch, or undefined when
 * nothing should be spawned. Preserves the contract that an unconfigured bundle install never contacts
 * an installer-recorded host unless the user configured a release server or explicitly opted into
 * automatic updates (`OMEGA_AUTO_UPDATE=1` / `config.json` `autoUpdate: true`).
 */
function selectBackgroundUpdateArgs(env: NodeJS.ProcessEnv, detectMethod: () => InstallMethod, interactive: boolean): readonly string[] | undefined {
  if (ownedByPackageManager(detectMethod)) {
    // The refresh may update a global npm install by itself (package-manager-update.ts): only for a person at a
    // terminal, never in CI or a script, and it never reaches the network under OMEGA_OFFLINE.
    return interactive && !isCiEnvironment(env) && !isOfflineMode(env) ? ["update", "--check", BACKGROUND_REFRESH_FLAG] : undefined;
  }
  if (!bundleRefreshWithoutServer(env, detectMethod)) {
    return ["update", "--check", BACKGROUND_REFRESH_FLAG];
  }
  try {
    if (!isAutoUpdateExplicitlyEnabled(env, readAutoUpdateConfig(env))) {
      return undefined;
    }
    const method = detectMethod();
    if (method.kind !== "npm-bundle") {
      return undefined;
    }
    const installDir = bundleInstallDir();
    if (installDir === undefined || readInstallerReleaseSource(installDir) === undefined) {
      return undefined;
    }
    return ["update", AUTO_UPDATE_FLAG, BACKGROUND_REFRESH_FLAG];
  } catch {
    return undefined;
  }
}

/**
 * Execute an atomic, SHA-256-verified self-update for an owned standalone bundle install under a
 * non-blocking lock. Keeps the replaced release at `.cli.previous` so `omega update rollback` always
 * reverts in one command. In background mode every failure is silent and exits 0.
 */
async function runAutoBundleUpdate(input: {
  readonly currentVersion: string;
  readonly installDir: string | undefined;
  readonly env: NodeJS.ProcessEnv;
  readonly io: ChatCommandIo;
  readonly background: boolean;
  readonly bundleSeams?: BundleUpdateSeams;
  readonly waitForLauncherExit?: () => Promise<boolean>;
  readonly otherBundleProcesses?: (installDir: string) => readonly number[] | undefined;
}): Promise<number> {
  const { currentVersion, installDir, env, io, background, bundleSeams, waitForLauncherExit, otherBundleProcesses } = input;
  if (installDir === undefined) {
    if (!background) {
      writeOut(io, "omega update — couldn't locate the running install directory to swap. Reinstall via the installer instead.\n");
    }
    return background ? 0 : 1;
  }
  if (background && !(await (waitForLauncherExit ?? (() => defaultWaitForLauncherExit(installDir)))())) {
    return 0;
  }
  const bundleProcesses = otherBundleProcesses ?? defaultOtherBundleProcesses;
  const anotherBundleSessionIsRunning = (): boolean =>
    ((bundleProcesses(installDir)?.length ?? 1) > 0);
  if (background && anotherBundleSessionIsRunning()) {
    return 0;
  }
  const skippedVersion = readUpdateCheckState(env)?.skippedVersion;
  const locked = await withAutoUpdateLock(env, async () => {
    // The launching session can exit while the lock is acquired. Re-check so a second chat cannot be swapped
    // underneath after the first process-table read.
    if (background && anotherBundleSessionIsRunning()) return undefined;
    return performBundleUpdate({
      currentVersion,
      installDir,
      confirmed: true,
      ...(skippedVersion !== undefined ? { skipVersion: skippedVersion } : {}),
      env,
      ...(bundleSeams !== undefined ? { seams: bundleSeams } : {})
    });
  });
  if (!locked.acquired || locked.value === undefined) {
    return 0;
  }
  const outcome = locked.value;
  if (outcome.kind === "swapped") {
    persistUpdateCheckState(
      {
        lastCheck: Date.now(),
        latestVersion: outcome.toVersion,
        updateAvailable: false,
        autoUpdatedFrom: outcome.fromVersion,
        autoUpdatedTo: outcome.toVersion
      },
      env
    );
    if (!background) {
      const [line] = renderBundleOutcome(outcome);
      writeOut(io, line);
      writeOut(io, renderKeptLine(outcome, previousInstallDir(installDir)));
      printReleaseProofVerdict(io);
    }
    return 0;
  }
  persistUpdateCheckState(
    {
      lastCheck: Date.now(),
      ...cacheFromOutcome(outcome),
      ...(skippedVersion !== undefined ? { skippedVersion } : {})
    },
    env
  );
  if (!background) {
    const [line, code] = renderBundleOutcome(outcome);
    writeOut(io, line);
    return code;
  }
  return 0;
}

/**
 * True when the refresh would be a bundle/unknown check with no release server configured — a child that
 * could only report "no release server is configured", so it is not spawned. The install is probed only
 * when no server is configured (a source checkout still refreshes via its own git remote).
 */
function ownedByPackageManager(detectMethod: () => InstallMethod): boolean {
  try {
    const kind = detectMethod().kind;
    return kind === "npm-registry" || kind === "homebrew";
  } catch {
    return false;
  }
}

function bundleRefreshWithoutServer(env: NodeJS.ProcessEnv, detectMethod: () => InstallMethod): boolean {
  try {
    const kind = detectMethod().kind;
    if (resolveReleaseSource(env).baseUrl.length > 0 && releaseSourceProblem(env) === undefined) {
      return false;
    }
    return kind !== "git-checkout";
  } catch {
    return false; // fail-soft: never let the probe break chat startup
  }
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskEchoedSpan } from "../environment-variable-name.js";
import { installOwnerVerdict } from "./install-owner.js";
import { autoUpdateLockPath, autoUpdateOffReason, isAutoUpdateDisabled, isAutoUpdateExplicitlyEnabled, isOfflineMode, readAutoUpdateConfig, unknownAutoUpdateSetting, withAutoUpdateLock } from "./auto-update.js";

import { HOMEBREW_FORMULA, homebrewTapFormulaUrl, parseHomebrewFormulaVersion } from "./homebrew-formula.js";
import {
  homebrewKegOf,
  otherBundleProcesses as defaultOtherBundleProcesses,
  packageManagerAdvice,
  runPackageManagerUpdate,
  waitForLauncherExit as defaultWaitForLauncherExit,
  withSkipped,
  type HomebrewKeg,
  type PackageManagerSeams
} from "./package-manager-update.js";
import { isCiEnvironment } from "../telemetry/config.js";
export { homebrewTapFormulaUrl, parseHomebrewFormulaVersion };

/**
 * Map a POSIX wrapper script at `<install>/node_modules/.bin/omega` back to its sibling
 * `omega-launch.cjs` so `detectInstallMethod(binPath)` classifies it identically to the entry.
 */
function resolveInstallerBinEntry(real: string): string {
  const binDir = path.dirname(real);
  const nodeModules = path.dirname(binDir);
  if (path.basename(binDir) !== ".bin" || path.basename(nodeModules) !== "node_modules") {
    return real;
  }
  for (const pkgPath of [path.join(nodeModules, "@omega", "cli"), path.join(nodeModules, "@future-agi", "omega")]) {
    const candidate = path.join(pkgPath, "omega-launch.cjs");
    if (existsSync(candidate) && existsSync(path.join(pkgPath, "package.json"))) {
      return candidate;
    }
  }
  return real;
}
