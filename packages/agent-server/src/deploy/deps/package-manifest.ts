// A project's package.json as a deploy reads it: one concern. Which dependencies the runtime provides (every
// runtime-provided Omega workspace package: the serve runtime ships them, and a deploy never fetches that scope from a registry, where
// the name could belong to anyone), which ones a deploy installs (every other production dependency), and which
// it cannot install from a bundle (a local path or a workspace link: the dependency stage gets package.json and
// the lockfile, nothing else). Nothing is resolved or installed here.

import { existsSync } from "node:fs";
import { readBundleInput } from "../bundle-secret-files.js";
import path from "node:path";
import { looksLikeCredential } from "@omega/studio";

export const DEPENDENCY_FIELDS = ["dependencies", "optionalDependencies", "devDependencies", "peerDependencies"] as const;
export type DependencyField = (typeof DEPENDENCY_FIELDS)[number];
/** The fields a production install installs. */
export const PRODUCTION_FIELDS: readonly DependencyField[] = ["dependencies", "optionalDependencies"];
/** Packages under this scope come with the serve runtime and are never installed by a deploy. */
export const RUNTIME_PROVIDED_SCOPE = "@omega/";

export type DependencySpecs = Readonly<Record<DependencyField, Readonly<Record<string, string>>>>;

export interface PackageManagerField {
  readonly name: string;
  readonly version: string;
}

export interface PackageManifest {
  readonly file: string;
  readonly json: Readonly<Record<string, unknown>>;
  readonly specs: DependencySpecs;
  /** `packageManager` as a name and a version (`pnpm@9.15.0+sha512.x` is pnpm 9.15.0), when it is set. */
  readonly packageManager: PackageManagerField | null;
}

export function isRuntimeProvided(name: string): boolean {
  return name.startsWith(RUNTIME_PROVIDED_SCOPE);
}

/** The project's package.json, undefined when it has none; a file that is not a JSON object is a problem. */
export function readPackageManifest(root: string): { readonly manifest?: PackageManifest; readonly problems: readonly string[] } {
  const file = path.join(root, "package.json");
  if (!existsSync(file)) return { problems: [] };
  let json: unknown;
  const text = readBundleInput(file);
  try { json = JSON.parse(text); }
  catch { return { problems: ["package.json is not valid JSON."] }; }
  if (json === null || typeof json !== "object" || Array.isArray(json)) return { problems: ["package.json is not a JSON object."] };
  const body = json as Record<string, unknown>;
  const problems: string[] = [];
  const specs = {} as Record<DependencyField, Record<string, string>>;
  for (const field of DEPENDENCY_FIELDS) {
    specs[field] = {};
    const value = body[field];
    if (value === undefined) continue;
    if (value === null || typeof value !== "object" || Array.isArray(value)) { problems.push(`package.json ${field} is not an object.`); continue; }
    for (const [name, spec] of Object.entries(value as Record<string, unknown>)) {
      // The entry's name and value are the file's text: the problem names the field and the shape it expects.
      if (typeof spec !== "string") problems.push(`package.json ${field} has an entry whose value is not a version string.`);
      else specs[field][name] = spec;
    }
  }
  const packageManager = parsePackageManager(body.packageManager);
  if (body.packageManager !== undefined && packageManager === null) {
    problems.push("package.json packageManager is not name@version (for example pnpm@9.15.9).");
  }
  return { manifest: { file, json: body, specs, packageManager }, problems };
}

export function parsePackageManager(value: unknown): PackageManagerField | null {
  if (typeof value !== "string") return null;
  const match = /^(npm|pnpm|yarn|bun)@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)(?:\+[0-9A-Za-z.:-]+)?$/.exec(value.trim());
  return match === null ? null : { name: match[1]!, version: match[2]! };
}

/** The production dependencies a deploy installs: every one not provided by the runtime, by name. */
export function installedDependencies(manifest: PackageManifest): Record<string, string> {
  const result: Record<string, string> = {};
  for (const field of PRODUCTION_FIELDS) {
    for (const [name, spec] of Object.entries(manifest.specs[field])) if (!isRuntimeProvided(name)) result[name] = spec;
  }
  return result;
}

/** The runtime-provided Omega packages the project declares for production. */
export function runtimeProvidedDependencies(manifest: PackageManifest): string[] {
  return [...new Set(PRODUCTION_FIELDS.flatMap((field) => Object.keys(manifest.specs[field]).filter(isRuntimeProvided)))].sort();
}

/** Why a dependency spec cannot be installed from what the dependency stage gets, or undefined when it can. */
export function specProblem(name: string, spec: string): string | undefined {
  // `"omega-core": "npm:@omega/core@1"` would fetch the runtime's own scope from a registry under another name.
  // The name and spec are the file's text: each is shown only in its documented shape (shownPackageName, shownSpec), and a
  // local path never is.
  const shown = shownPackageName(name);
  const alias = /^npm:(@[^@/\s]+\/[^@\s]+)/.exec(spec.trim())?.[1];
  if (alias !== undefined && isRuntimeProvided(alias)) {
    const version = /^npm:@[^@/\s]+\/[^@\s]+@(.+)$/.exec(spec.trim())?.[1];
    const as = shownPackageName(alias) === alias && version !== undefined && shownSpec(version) !== undefined ? ` "${spec.trim()}",` : "";
    return `${shown} is${as} an alias of ${shownPackageName(alias)}: the runtime provides every ${RUNTIME_PROVIDED_SCOPE}* package and a deploy never fetches ` +
      `that scope from a registry, so depend on ${shownPackageName(alias)} by its own name (or remove ${shown}), run your package manager's install, then deploy again.`;
  }
  if (spec.startsWith("workspace:")) {
    const link = /^workspace:(?:[*^~]|(.+))$/.exec(spec);
    const as = link !== null && (link[1] === undefined || shownSpec(link[1]) !== undefined) ? ` "${spec}",` : "";
    return `${shown} is${as} a workspace link: a deploy installs one project from its registry, so publish ${shown} to a registry the build can reach.`;
  }
  if (/^(file|link|portal):/.test(spec) || /^(\.{1,2}\/|\/|~\/)/.test(spec)) {
    return `${shown} is a local path: the dependency stage installs from a registry with package.json and the lockfile only, ` +
      `so publish ${shown} to a registry the build can reach.`;
  }
  return undefined;
}

/** Whether a dependency comes from git (the dependency stage then needs git, which the runtime image lacks). */
export function usesGit(spec: string): boolean {
  return /^(git\+|git:|github:|gitlab:|bitbucket:)/.test(spec) || /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(#.*)?$/.test(spec);
}

/**
 * package.json as the dependency stage gets it: no runtime-provided package in any dependency field, and no
 * override or resolution of one (npm `overrides`, pnpm `pnpm.overrides`, yarn `resolutions`), because those
 * usually point at an Omega checkout on the developer's machine; pnpm compares its overrides with the
 * lockfile's, which is pruned the same way. The project's own lifecycle scripts go too: they need its source.
 */
export function withoutRuntimeProvided(manifest: PackageManifest): Record<string, unknown> {
  const pruned: Record<string, unknown> = { ...manifest.json };
  for (const field of DEPENDENCY_FIELDS) {
    if (manifest.json[field] === undefined) continue;
    pruned[field] = Object.fromEntries(Object.entries(manifest.specs[field]).filter(([name]) => !isRuntimeProvided(name)));
  }
  for (const field of ["overrides", "resolutions"] as const) setOrDelete(pruned, field, withoutRuntimeKeys(manifest.json[field]));
  if (isObject(manifest.json.pnpm)) {
    const pnpm: Record<string, unknown> = { ...manifest.json.pnpm };
    setOrDelete(pnpm, "overrides", withoutRuntimeKeys(pnpm.overrides));
    setOrDelete(pruned, "pnpm", Object.keys(pnpm).length === 0 ? undefined : pnpm);
  }
  delete pruned.scripts;
  return pruned;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function setOrDelete(target: Record<string, unknown>, key: string, value: unknown): void {
  if (value === undefined) delete target[key];
  else target[key] = value;
}

/**
 * An overrides-style map without the keys naming a runtime-provided package (`@omega/x`, `@omega/x@1`,
 * `a>@omega/x`, `**\/@omega/x`); undefined when nothing is left, so an emptied map is removed, not kept empty.
 */
function withoutRuntimeKeys(value: unknown): unknown {
  if (!isObject(value)) return value;
  const kept = Object.entries(value).filter(([key]) => !namesRuntimeProvided(key));
  return kept.length === 0 ? undefined : Object.fromEntries(kept);
}

/** Whether an override key's target package is runtime-provided: the last `>`-separated selector, version range removed. */
export function namesRuntimeProvided(key: string): boolean {
  const target = key.split(">").at(-1)!.replace(/^\*\*\//, "").trim();
  return isRuntimeProvided(target);
}

/**
 * npm's documented package-name shape (URL-safe, not starting with . or _, at most 214 characters; capitals only in
 * older names): only such a name is shown. A package name is the id a registry resolves, needed to say what to fix.
 */
const NPM_PACKAGE_NAME = /^(?:@[A-Za-z0-9~-][A-Za-z0-9._~-]*\/)?[A-Za-z0-9~-][A-Za-z0-9._~-]*$/;

/**
 * A dependency's name as a deploy message may show it: the name when it has npm's package-name shape and does not look
 * like a credential (@omega/studio looksLikeCredential), else a fixed phrase.
 */
export function shownPackageName(name: string): string {
  return name.length <= 214 && NPM_PACKAGE_NAME.test(name) && !looksLikeCredential(name) ? name : "a dependency whose name is not an npm package name";
}

const SEMVER_COMPARATOR = String.raw`(?:[\^~]|[<>]=?|=)?v?(?:0|[1-9][0-9]{0,8}|[xX*])(?:\.(?:0|[1-9][0-9]{0,8}|[xX*])){0,2}(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?`;
/** A semver range (comparators joined by spaces, " - " or "||"), the shape a registry dependency's spec documents. */
const SEMVER_RANGE = new RegExp(`^${SEMVER_COMPARATOR}(?:(?:\\s*\\|\\|\\s*|\\s+-\\s+|\\s+)${SEMVER_COMPARATOR})*$`);

/**
 * A dependency spec as a deploy message may show it: a semver range of at most 64 characters that does not look like a
 * credential, else undefined. Any other spec (a URL that may carry credentials, a git or local path, a tag) is the
 * file's text and is never shown.
 */
export function shownSpec(spec: string): string | undefined {
  return spec.length <= 64 && SEMVER_RANGE.test(spec) && !looksLikeCredential(spec) ? spec : undefined;
}
