/**
 * `omega update rollback` for install.sh's bundle (the layout both installers write: `<install dir>/
 * node_modules/@omega/cli` beside install.sh's receipt, install-owner.ts): put back the version the last
 * `omega update --yes` replaced, one step back.
 *
 * `omega update --yes` keeps the install it replaces beside the live one, at {@link previousInstallDir}
 * (apply-bundle-swap.sh, its fourth argument). Rollback checks that copy is the bundle install.sh installs
 * (launcher, entry, the same `@omega/cli` manifest, no registry release identity) and that its `--version`
 * reports its manifest's version (started by the resolver, module-scope.ts, which runs only the copy kept
 * beside omega's own package), then swaps the two directories with renames in one parent directory, so
 * the `omega` link keeps pointing at the same path. The release it replaced becomes the kept copy, so a
 * second rollback returns to it. Only install.sh's install is swapped (its receipt), as only that one is
 * updated in place. The kept copy sits inside the install directory, so `install.sh` and the `curl | sh`
 * installer, which replace that whole directory, and `install.sh uninstall` remove it too.
 *
 * Nothing here touches the network.
 */
import { existsSync, lstatSync, readFileSync, renameSync } from "node:fs";
import path from "node:path";
import { keptPackageDir, runKeptPackageSync } from "@omega/studio";
import { installOwnerVerdict, type InstallOwnerVerdict } from "./install-owner.js";
import { readInstallerReleaseSource } from "./installer-release-source.js";

/** The file every bundle install holds (bundle.mjs's launcher); apply-bundle-swap.sh gates on it too. */
const LAUNCHER = "omega-launch.cjs";
const ENTRY = "omega.mjs";

/** Where `omega update --yes` keeps the install it replaced: a hidden sibling of the install dir (module-scope.ts's rule). Pure. */
export function previousInstallDir(installDir: string): string {
  return keptPackageDir(installDir);
}

/** What a bundle directory's package.json declares (undefined when it has none). */
export interface InstallIdentity {
  readonly name?: string;
  readonly version?: string;
  /** True when the manifest carries a release identity: the package npm installs from a registry, not install.sh's bundle. */
  readonly registryPackage: boolean;
}

export function readInstallIdentity(dir: string): InstallIdentity | undefined {
  try {
    const parsed = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")) as Record<string, unknown>;
    return {
      ...(typeof parsed["name"] === "string" ? { name: parsed["name"] } : {}),
      ...(typeof parsed["version"] === "string" && parsed["version"].length > 0 ? { version: parsed["version"] } : {}),
      registryPackage: parsed["omegaRelease"] !== undefined
    };
  } catch {
    return undefined;
  }
}

export type BundleRollbackOutcome =
  | {
      readonly kind: "rolled-back";
      readonly installDir: string;
      /** The install directory the user knows (install.sh's `--install-dir`), from its receipt. */
      readonly installRoot: string;
      readonly keptDir: string;
      readonly fromVersion: string;
      readonly toVersion: string;
      /** Where the release rolled back from now is: `keptDir`, or a leftover path when that rename failed. */
      readonly replacedAt: string;
    }
  | {
      readonly kind: "nothing-kept";
      readonly installDir: string;
      readonly keptDir: string;
      /** Why `omega update --yes` does not replace this copy (no install.sh receipt), when it does not. */
      readonly notSelfUpdating?: string;
    }
  | {
      readonly kind: "refused";
      readonly reason: string;
      /** Set only when a rename failed and its restore failed too: the current install is left here, not in place. */
      readonly strandedAt?: string;
      /** True when the kept copy is the version already installed: there is no earlier one to put back. */
      readonly sameVersion?: true;
    };

export interface BundleRollbackSeams {
  /**
   * What the kept directory's build reports for `--version`; undefined when it fails. Default: its `omega` bin
   * with this Node, started by the resolver (module-scope.ts runKeptPackageSync), which runs only the copy kept
   * beside the package that holds {@link anchor}.
   */
  readonly reportedVersion?: (dir: string) => string | undefined;
  /** A module of the running install (default: this module): the default check starts only the copy kept beside its package. */
  readonly anchor?: string | URL;
  /** rename(2) (default: fs.renameSync). A seam so the restore path after a failed rename is testable. */
  readonly rename?: (from: string, to: string) => void;
  /** Whether install.sh owns the install dir (default: its receipt, install-owner.ts). */
  readonly checkInstallOwner?: (installDir: string) => InstallOwnerVerdict;
}

/**
 * Swap the kept previous install back into `installDir`. Every check runs before the first rename, and a
 * failed second rename puts the current install back, so a refusal leaves both directories as they were.
 */
export function rollbackBundleInstall(installDir: string, seams: BundleRollbackSeams = {}): BundleRollbackOutcome {
  const live = path.resolve(installDir);
  const keptDir = previousInstallDir(live);
  const rename = seams.rename ?? renameSync;
  const reportedVersion = seams.reportedVersion ?? ((dir: string) => keptReportedVersion(seams.anchor ?? import.meta.url, dir));
  const owner = (seams.checkInstallOwner ?? installOwnerVerdict)(live);

  if (!pathExists(keptDir)) {
    return { kind: "nothing-kept", installDir: live, keptDir, ...(owner.ok ? {} : { notSelfUpdating: owner.reason }) };
  }
  if (!owner.ok) {
    return { kind: "refused", reason: `not replacing these files: ${owner.reason}; only a copy installed by install.sh is rolled back in place` };
  }
  if (!isRealDirectory(keptDir)) {
    return { kind: "refused", reason: `${keptDir} is not a directory, so it is not a kept install` };
  }
  if (!isRealDirectory(live) || !existsSync(path.join(live, LAUNCHER))) {
    return { kind: "refused", reason: `${live} does not look like an Omega install (no ${LAUNCHER})` };
  }
  const current = readInstallIdentity(live);
  const kept = readInstallIdentity(keptDir);
  if (!existsSync(path.join(keptDir, LAUNCHER)) || !existsSync(path.join(keptDir, ENTRY)) || kept?.version === undefined) {
    return { kind: "refused", reason: `${keptDir} is not a complete Omega install (it needs ${LAUNCHER}, ${ENTRY} and a package.json version)` };
  }
  const githubBundle = readInstallerReleaseSource(live)?.channel === "github";
  const isGitHubBundleName = (name: string | undefined): boolean => name === "@omega/cli" || name === "@future-agi/omega";
  if (
    current?.name !== undefined &&
    kept.name !== current.name &&
    !(githubBundle && isGitHubBundleName(current.name) && isGitHubBundleName(kept.name))
  ) {
    return { kind: "refused", reason: `${keptDir} holds ${kept.name ?? "an unnamed package"}, not ${current.name}` };
  }
  if (kept.registryPackage && !(githubBundle && kept.name === "@future-agi/omega")) {
    return { kind: "refused", reason: `${keptDir} is the package npm installs from a registry (it carries a release identity), not the bundle install.sh installs` };
  }
  if (kept.version === current?.version) {
    return { kind: "refused", reason: `the copy kept at ${keptDir} is omega ${kept.version} too, the version already installed, so there is no earlier version to put back`, sameVersion: true };
  }
  const reported = reportedVersion(keptDir);
  if (reported === undefined) {
    return { kind: "refused", reason: `the kept build at ${keptDir} failed its --version check on this Node (${process.version})` };
  }
  if (reported !== kept.version) {
    return { kind: "refused", reason: `the kept build at ${keptDir} reports version ${reported}, not ${kept.version}` };
  }

  const aside = path.join(path.dirname(live), `.omega-rollback-aside.${process.pid}.${Date.now()}`);
  try {
    rename(live, aside);
  } catch (error) {
    return { kind: "refused", reason: maskCaughtErrorText(error, `could not move ${live} aside: ${(error as Error).message}`) };
  }
  try {
    rename(keptDir, live);
  } catch (error) {
    try {
      rename(aside, live);
    } catch {
      return {
        kind: "refused",
        reason: maskCaughtErrorText(error, `could not move ${keptDir} into place (${(error as Error).message}), nor put the current install back: it is at ${aside}; move it to ${live}`),
        strandedAt: aside
      };
    }
    return { kind: "refused", reason: maskCaughtErrorText(error, `could not move ${keptDir} into place: ${(error as Error).message}`) };
  }
  let replacedAt = keptDir;
  try {
    rename(aside, keptDir);
  } catch {
    replacedAt = aside; // the rollback itself is done; say where the replaced release is
  }
  return {
    kind: "rolled-back",
    installDir: live,
    installRoot: owner.installRoot,
    keptDir,
    fromVersion: current?.version ?? "(unknown version)",
    toVersion: kept.version,
    replacedAt
  };
}

/**
 * The terminal text and exit code for a bundle rollback. Pure. `installHint` is the line on installing a
 * specific version the command prints for install.sh's copy when no earlier version is kept (update-command.ts).
 */
export function renderBundleRollback(outcome: BundleRollbackOutcome, installHint = ""): readonly [string, number] {
  switch (outcome.kind) {
    case "rolled-back": {
      const head = `omega update rollback — ✓ rolled back omega ${outcome.fromVersion} → ${outcome.toVersion} in ${outcome.installRoot}.\n`;
      return outcome.replacedAt === outcome.keptDir
        ? [`${head}  omega ${outcome.fromVersion} is kept at ${outcome.keptDir}: \`omega update rollback\` again returns to it.\n`, 0]
        : [`${head}  omega ${outcome.fromVersion} could not be kept at ${outcome.keptDir}; it was left at ${outcome.replacedAt}.\n`, 0];
    }
    case "nothing-kept":
      return [
        outcome.notSelfUpdating === undefined
          ? `omega update rollback — nothing to roll back to: no previous install is kept at ${outcome.keptDir}.\n` +
              "  `omega update --yes` keeps the version it replaces there, so a copy it has not updated has none.\n" +
              installHint
          : `omega update rollback — nothing to roll back to: ${outcome.notSelfUpdating}, so \`omega update --yes\` does not replace this copy or keep one of it.\n` +
              "  Install the version you want the way this copy was installed.\n",
        1
      ];
    case "refused":
      return [`omega update rollback — ✗ ${outcome.reason}.${outcome.strandedAt === undefined ? " Nothing was changed." : ""}\n${outcome.sameVersion === true ? installHint : ""}`, 1];
  }
}

/** `<kept copy> --version` through the resolver: a copy that is not the one kept beside `anchor`'s package is never started. */
function keptReportedVersion(anchor: string | URL, dir: string): string | undefined {
  try {
    return runKeptPackageSync(anchor, dir, ["--version"], { stdio: ["ignore", "pipe", "ignore"], timeout: 60_000 }).trim();
  } catch {
    return undefined;
  }
}

function pathExists(target: string): boolean {
  try {
    lstatSync(target);
    return true;
  } catch {
    return false;
  }
}

function isRealDirectory(target: string): boolean {
  try {
    return lstatSync(target).isDirectory();
  } catch {
    return false;
  }
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText } from "../environment-variable-name.js";
