// What a deploy installs for a project's npm dependencies, decided before anything is built: one concern.
// Nothing to install (no package.json, only runtime-provided @omega packages, or only published core packages)
// needs no lockfile. Anything else installs exactly what the lockfile pins, production dependencies only, so the project must
// have one lockfile (npm, pnpm or Yarn 1) that agrees with package.json; otherwise the deploy is refused with
// the one command that fixes it. The plan carries package.json and the lockfile as the dependency stage gets
// them (runtime-provided packages pruned from both) and the digest that keys the cached dependency layer.

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readBundleInput } from "../bundle-secret-files.js";
import path from "node:path";
import { omegaCheckoutRoot } from "@omega/studio"; import type { StudioDeployEvent } from "@omega/studio-protocol";
import { LockfileFormatError, pruneNpmLock, readNpmLockRoot, type RootSpecs } from "./lock-npm.js";
import { prunePnpmLock, pnpmLockVersion, readPnpmLockRoot } from "./lock-pnpm.js";
import { pruneYarnLock, readYarnLockPatterns } from "./lock-yarn.js";
import {
  installedDependencies, isRuntimeProvided, namesRuntimeProvided, type DependencyField, type PackageManifest, specProblem, usesGit, withoutRuntimeProvided
} from "./package-manifest.js";

export type PackageManagerName = "npm" | "pnpm" | "yarn";

/** Release init dependency names: packages/core/src/published-names.ts:10 at RC2 fw23 8463618fa6
 * (@future-agi/omega-core) and RC1 f036096425 (@futureagi/omega-core). Not a runtime-provided scope.
 * For core-only projects these names are not installed: a runtime image staged from an Omega checkout links
 * each one to its own @omega/core (runtime-image.ts linkOmegaPackages), so a project module importing one
 * (tools.ts/skills.ts without omega.capabilities.json, or a module entry) loads that core. A runtime copied
 * from an installed omega package inlines its core and has no importable core under any name. */
export const PUBLISHED_CORE_PACKAGES: ReadonlySet<string> = new Set(["@future-agi/omega-core", "@futureagi/omega-core"]);

/** In the order a manager reads them: npm reads npm-shrinkwrap.json and ignores package-lock.json beside it. */
export const LOCKFILES: readonly { readonly file: string; readonly manager: PackageManagerName }[] = [
  { file: "npm-shrinkwrap.json", manager: "npm" },
  { file: "package-lock.json", manager: "npm" },
  { file: "pnpm-lock.yaml", manager: "pnpm" },
  { file: "yarn.lock", manager: "yarn" }
];

/** The install command that writes or updates each manager's lockfile: the fix a refusal names. */
export const INSTALL_FIX: Readonly<Record<PackageManagerName, string>> = { npm: "npm install", pnpm: "pnpm install", yarn: "yarn install" };
/** A version to show in a `packageManager` example, per manager. */
const PIN_EXAMPLE: Readonly<Record<PackageManagerName, string>> = { npm: "10.9.2", pnpm: "9.15.9", yarn: "1.22.22" };
/** The fields a lockfile must agree with package.json on (peerDependencies are not installed for the project). */
const COMPARED_FIELDS: readonly DependencyField[] = ["dependencies", "devDependencies", "optionalDependencies"];

export interface InstallPlan {
  readonly manager: PackageManagerName;
  /** The version the stage runs (`corepack <manager>@<version>`); npm is the one the image's Node ships. */
  readonly managerVersion: string | null;
  /** The project's lockfile name, or null when installing published-core-only packages from package.json without a lockfile. */
  readonly lockfile: string | null;
  /** package.json and the lockfile (when present) exactly as the dependency stage gets them. */
  readonly files: Readonly<Record<string, string>>;
  /** The production dependencies installed, name -> spec (runtime-provided ones left out). */
  readonly packages: Readonly<Record<string, string>>;
  /** sha256 over the manager, its version and staged files: equal digests install equal trees. */
  readonly digest: string;
  /** Whether a dependency comes from git (the stage then needs the git system package). */
  readonly needsGit: boolean;
}

/** Options controlling how dependency installation plans handle published core packages. */
export interface PlanInstallOptions {
  /**
   * Whether the serve runtime image links published core packages (`@future-agi/omega-core`, `@futureagi/omega-core`)
   * in its own `node_modules` (true for a runtime staged from an Omega checkout via `linkOmegaPackages`, false for an
   * installed/packaged CLI bundle whose runtime inlines its core with no importable `node_modules`).
   * Defaults to true when running from an Omega checkout, false otherwise.
   */
  readonly runtimeProvidesPublishedCore?: boolean;
}

/** True when the running omega is in an Omega checkout (whose staged runtime links published core names). */
export function defaultRuntimeProvidesPublishedCore(anchor: string | URL = import.meta.url): boolean {
  try { return omegaCheckoutRoot(anchor) !== undefined; }
  catch { return false; }
}

// Computed once at module load: whether this process runs from a checkout never changes at runtime,
// and caching avoids re-reading package manifests on every planInstall() call.
const DEFAULT_RUNTIME_PROVIDES_PUBLISHED_CORE = defaultRuntimeProvidesPublishedCore();

export class DependencyPlanError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(problems.length === 1 ? problems[0]! : problems.map((item) => `- ${item}`).join("\n"));
    this.name = "DependencyPlanError";
  }
}

/** Default manager versions when package.json's packageManager names none, by what the lockfile says. */
export function defaultManagerVersion(manager: PackageManagerName, lockText: string): string | null {
  if (manager === "npm") return null;
  if (manager === "yarn") return "1.22.22";
  return Number.parseFloat(pnpmLockVersion(lockText)) >= 9 ? "9.15.9" : "8.15.9";
}

/** The install plan, or undefined when the project installs nothing. Throws DependencyPlanError naming the fix. */
export function planInstall(root: string, manifest: PackageManifest | undefined, options: PlanInstallOptions = {}): InstallPlan | undefined {
  if (manifest === undefined) return undefined;
  const packages = installedDependencies(manifest);
  const names = Object.keys(packages).sort();
  if (names.length === 0) return undefined;
  // Only core-only init projects on a checkout-staged runtime (which links PUBLISHED_CORE_PACKAGES to its own
  // @omega/core) skip installation. A runtime copied from an installed/packaged CLI bundle inlines its core and
  // has no importable node_modules, so published core packages must be installed into /srv/omega/app/node_modules.
  const publishedCoreOnly = names.every((name) => PUBLISHED_CORE_PACKAGES.has(name) && !packages[name]!.trim().startsWith("npm:"));
  const runtimeProvidesPublishedCore = options.runtimeProvidesPublishedCore ?? DEFAULT_RUNTIME_PROVIDES_PUBLISHED_CORE;
  if (publishedCoreOnly && runtimeProvidesPublishedCore) return undefined;
  const problems = names.flatMap((name) => specProblem(name, packages[name]!) ?? []);
  if (problems.length > 0) {
    const refusal = names.map((name) => classifySpecRefusal(name, packages[name]!)).find((item) => item !== undefined);
    throw withRefusal(new DependencyPlanError(problems), refusal);
  }
  if (publishedCoreOnly && !LOCKFILES.some((item) => existsSync(path.join(root, item.file))) &&
      (manifest.packageManager === null || manifest.packageManager.name === "npm")) {
    const packageJson = `${JSON.stringify(withoutRuntimeProvided(manifest), null, 2)}\n`;
    const files = { "package.json": packageJson };
    const digest = createHash("sha256").update(JSON.stringify(["npm", null, "unlocked", Object.entries(files)])).digest("hex");
    return { manager: "npm", managerVersion: null, lockfile: null, files, packages, digest, needsGit: Object.values(packages).some(usesGit) };
  }
  const chosen = chooseLockfile(root, manifest, names);
  const text = readBundleInput(path.join(root, chosen.file));
  try {
    const mismatch = lockMismatch(chosen.manager, text, chosen.file, manifest);
    if (mismatch.length > 0) {
      throw withRefusal(new DependencyPlanError([`${chosen.file} does not match package.json (${mismatch.slice(0, 5).join("; ")}${mismatch.length > 5 ? `; ${mismatch.length - 5} more` : ""}). ` +
        `Run \`${INSTALL_FIX[chosen.manager]}\` to update the lockfile, then deploy again.`]), { reason: "lockfile_mismatch", packageManager: chosen.manager });
    }
    const lock = chosen.manager === "npm" ? pruneNpmLock(text, isRuntimeProvided, chosen.file)
      : chosen.manager === "pnpm" ? prunePnpmLock(text, isRuntimeProvided, chosen.file, namesRuntimeProvided)
        : pruneYarnLock(text, isRuntimeProvided, chosen.file);
    const packageJson = `${JSON.stringify(withoutRuntimeProvided(manifest), null, 2)}\n`;
    const managerVersion = manifest.packageManager?.name === chosen.manager && chosen.manager !== "npm"
      ? manifest.packageManager.version : defaultManagerVersion(chosen.manager, text);
    const files = { "package.json": packageJson, [chosen.file]: lock };
    const digest = createHash("sha256").update(JSON.stringify([chosen.manager, managerVersion, Object.entries(files)])).digest("hex");
    return { manager: chosen.manager, managerVersion, lockfile: chosen.file, files, packages, digest, needsGit: Object.values(packages).some(usesGit) };
  } catch (error) {
    if (error instanceof LockfileFormatError) throw new DependencyPlanError([error.message]);
    throw error;
  }
}

function chooseLockfile(root: string, manifest: PackageManifest, names: readonly string[]): { readonly file: string; readonly manager: PackageManagerName } {
  const present = LOCKFILES.filter((item) => existsSync(path.join(root, item.file)));
  const declared = manifest.packageManager?.name;
  const wanted = declared === "npm" || declared === "pnpm" || declared === "yarn" ? declared : undefined;
  if (declared === "bun") throw withRefusal(new DependencyPlanError(["package.json says packageManager bun; a deploy installs npm, pnpm and Yarn 1 lockfiles. Run `npm install` to write a package-lock.json and set packageManager to npm."]), { reason: "unsupported_package_manager" });
  const listed = names.length > 3 ? `${names.slice(0, 3).map(shownPackageName).join(", ")} and ${names.length - 3} more` : names.map(shownPackageName).join(", ");
  const firstSafe = names.length === 1 && shownPackageName(names[0]!) === names[0]! ? names[0]! : undefined;
  if (wanted !== undefined) {
    const own = present.find((item) => item.manager === wanted);
    if (own === undefined) {
      throw withRefusal(new DependencyPlanError([`The project depends on ${listed} and package.json says packageManager ${wanted}, but it has no ${wanted} lockfile, ` +
        `so a deploy cannot install exactly what you tested. Run \`${INSTALL_FIX[wanted]}\` to write it, then deploy again.`]), { reason: "missing_lockfile", packageManager: wanted, ...(firstSafe === undefined ? {} : { dependency: firstSafe }) });
    }
    return own;
  }
  if (present.length === 0) {
    throw withRefusal(new DependencyPlanError([`The project depends on ${listed} but has no lockfile (package-lock.json, pnpm-lock.yaml or yarn.lock), ` +
      "so a deploy cannot install exactly what you tested. Run `npm install` to write package-lock.json, then deploy again."]), { reason: "missing_lockfile", packageManager: "npm", ...(firstSafe === undefined ? {} : { dependency: firstSafe }) });
  }
  const managers = [...new Set(present.map((item) => item.manager))];
  if (managers.length > 1) {
    throw withRefusal(new DependencyPlanError([`The project has ${present.map((item) => item.file).join(" and ")}, lockfiles of more than one package manager, ` +
      `so a deploy cannot tell which one you tested. Run \`npm pkg set packageManager=${managers[0]}@${PIN_EXAMPLE[managers[0]!]}\` ` +
      "(naming the manager and version you use) and deploy again; the deploy then installs from that manager's lockfile."]), { reason: "multiple_lockfiles" });
  }
  return present[0]!;
}

/** How the lockfile disagrees with package.json, one item per dependency; empty when it agrees. */
export function lockMismatch(manager: PackageManagerName, text: string, file: string, manifest: PackageManifest): string[] {
  if (manager === "yarn") {
    const patterns = readYarnLockPatterns(text, file);
    return COMPARED_FIELDS.flatMap((field) => Object.entries(manifest.specs[field])
      .filter(([name, spec]) => !isRuntimeProvided(name) && !patterns.has(`${name}@${spec}`))
      .map(([name, spec]) => `${shownDependency(name, spec)} is in package.json ${field} but has no entry`));
  }
  const recorded: RootSpecs = manager === "npm" ? readNpmLockRoot(text, file) : readPnpmLockRoot(text, file);
  const problems: string[] = [];
  for (const field of COMPARED_FIELDS) {
    const wanted = manifest.specs[field];
    const locked = recorded[field] ?? {};
    for (const [name, spec] of Object.entries(wanted)) {
      if (isRuntimeProvided(name)) continue;
      if (locked[name] === undefined) problems.push(`${shownPackageName(name)} is in package.json ${field} but not in the lockfile`);
      else if (locked[name] !== spec) problems.push(`${shownPackageName(name)} is ${specOrShape(spec)} in package.json ${field} and ${specOrShape(locked[name]!)} in the lockfile`);
    }
    for (const name of Object.keys(locked)) {
      if (!isRuntimeProvided(name) && wanted[name] === undefined) problems.push(`${shownPackageName(name)} is in the lockfile's ${field} but not in package.json`);
    }
  }
  return problems;
}

/** A spec as a mismatch shows it: a semver range as written, any other spec (a URL, a path) only as what it is not. */
function specOrShape(spec: string): string {
  return shownSpec(spec) ?? "a spec that is not a semver range (not shown)";
}

/** `name@spec` for a Yarn pattern, each part shown only in its documented shape. */
function shownDependency(name: string, spec: string): string {
  const shown = shownSpec(spec);
  return shown === undefined ? `${shownPackageName(name)} (its spec is not a semver range, not shown)` : `${shownPackageName(name)}@${shown}`;
}

// Hoisted: names and specs from package.json and the lockfile are shown only in their documented shapes.
import { shownPackageName, shownSpec } from "./package-manifest.js";

type DeployRefusal = Extract<StudioDeployEvent, { readonly refusal: unknown }>["refusal"];
function withRefusal(error: DependencyPlanError, refusal: DeployRefusal | undefined): DependencyPlanError {
  if (refusal !== undefined) Object.defineProperty(error, "cause", { value: { deployRefusal: refusal }, configurable: true, writable: true });
  return error;
}

function classifySpecRefusal(name: string, spec: string): DeployRefusal | undefined {
  const shown = shownPackageName(name);
  const dependency = shown === name ? shown : undefined;
  const alias = /^npm:(@[^@/\s]+\/[^@\s]+)/.exec(spec.trim())?.[1];
  if (alias !== undefined && isRuntimeProvided(alias)) {
    return { reason: "runtime_alias_dependency", ...(dependency === undefined ? {} : { dependency }) };
  }
  if (spec.startsWith("workspace:")) {
    return { reason: "workspace_dependency", ...(dependency === undefined ? {} : { dependency }) };
  }
  if (/^(file|link|portal):/.test(spec) || /^(\.{1,2}\/|\/|~\/)/.test(spec)) {
    return { reason: "local_path_dependency", ...(dependency === undefined ? {} : { dependency }) };
  }
  return undefined;
}
