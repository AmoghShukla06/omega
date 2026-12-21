// Omega's published package coordinates, from the one config value in release/distribution.json.
//
// The workspace keeps its internal @omega/* names (the npm scope belongs to third parties,
// and pnpm has no publishConfig.name, so an in-tree rename would have to touch every manifest,
// import and page at once). Every shipped name is derived here instead, from `names.npm`:
//   @omega/cli      -> names.npm                 (the `omega` command, e.g. @future-agi/omega)
//   @omega/<name>   -> `${names.npm}-<name>`     (a library, e.g. @future-agi/omega-core)
// Omega has no Python distribution; legacy Python release coordinates are rejected.
// Change the names in the JSON and every staged manifest, rewritten import, install command and
// docs install step follows.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(here, "..", "..");
export const DISTRIBUTION_FILE = path.join(REPO_ROOT, "release", "distribution.json");

/** The launch gate's public npm destination; staging alone never publishes. */
export const PUBLIC_NPM_REGISTRY = "https://registry.npmjs.org/";

/** Registry embedded in staged artifacts; only an explicit option selects the launch gate. */
export function stagingRegistry(dist, { publicRegistry = false } = {}) {
  return publicRegistry === true ? PUBLIC_NPM_REGISTRY : dist.channel.placeholderRegistry;
}

/** Public registry hosts: publish-local must never publish to them, even for publicly staged artifacts. */
export const PUBLIC_REGISTRY_HOSTS = Object.freeze([
  "registry.npmjs.org",
  "registry.npmjs.com",
  "registry.yarnpkg.com",
  "pypi.org",
  "upload.pypi.org",
  "test.pypi.org",
  "files.pythonhosted.org"
]);

/**
 * DNS zones Future AGI provably holds. A published URL (docs, the release server an installer
 * downloads from) must be on one of them, never on a name anyone could register: futureagi.com is
 * delegated to Cloudflare (byron/galilea.ns.cloudflare.com, SOA dns.cloudflare.com), while
 * futureagi.dev has no NS and no SOA record (`dig`, recorded in .omega/program/CLI-DIST/dns.txt).
 */
export const OWNED_ZONES = Object.freeze(["futureagi.com"]);

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const NPM_SCOPED = /^@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/;
const NPM_ANY = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const PYPI_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
const WORKSPACE = /^@omega\/[a-z0-9][a-z0-9-]*$/;

/** PEP 503 normalisation: PyPI treats `A_b`, `a-b` and `a.b` as one name. */
export function normalizePypiName(name) {
  return String(name).toLowerCase().replace(/[-_.]+/g, "-");
}

/** Does `name` match a pattern such as `@omega/*` or an exact name? */
export function matchesNamePattern(pattern, name) {
  if (pattern.endsWith("/*")) return name.startsWith(pattern.slice(0, -1));
  return pattern === name;
}

export function isLoopbackHost(hostname) {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

/** Is `hostname` one of OWNED_ZONES or a name under one? */
export function isOwnedHost(hostname) {
  const host = String(hostname).toLowerCase().replace(/\.$/, "");
  return OWNED_ZONES.some((zone) => host === zone || host.endsWith(`.${zone}`));
}

/** An https URL on an owned zone, with no credentials, query or fragment; returns the URL or the reason it is not one. */
export function ownedHttpsUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, reason: `${JSON.stringify(value)} is not a URL` };
  }
  if (url.protocol !== "https:") return { ok: false, reason: `${url.href} is not https` };
  if (url.username || url.password || url.search || url.hash) return { ok: false, reason: `${url.href} carries credentials, a query or a fragment` };
  if (!isOwnedHost(url.hostname)) return { ok: false, reason: `${url.hostname} is not on a zone Future AGI holds (${OWNED_ZONES.join(", ")})` };
  return { ok: true, url };
}

function fail(message) {
  throw new Error(`release/distribution.json: ${message}`);
}

/** Validate a parsed distribution config. Returns it frozen; throws with the first problem found. */
export function validateDistribution(raw) {
  if (raw === null || typeof raw !== "object") fail("must be a JSON object");
  if (raw.schemaVersion !== 1) fail(`schemaVersion must be 1 (got ${JSON.stringify(raw.schemaVersion)})`);
  const npm = raw.names?.npm;
  if (raw.names && Object.prototype.hasOwnProperty.call(raw.names, "pypi")) fail("Omega has no Python distribution; remove the legacy Python coordinate");
  if (typeof npm !== "string" || !NPM_SCOPED.test(npm) || npm.length > 200) {
    fail(`names.npm must be a scoped npm name like @scope/name (got ${JSON.stringify(npm)})`);
  }

  const heldNpm = raw.thirdPartyHeld?.npm ?? [];
  if (!Array.isArray(heldNpm) || heldNpm.length === 0) fail("thirdPartyHeld.npm must list the names we must never publish or install");
  if (heldNpm.some((pattern) => matchesNamePattern(pattern, npm) || matchesNamePattern(pattern, `${npm}-x`))) {
    fail(`names.npm ${npm} falls under a third-party-held name (${heldNpm.join(", ")})`);
  }

  const channel = raw.channel ?? {};
  let placeholder;
  try {
    placeholder = new URL(channel.placeholderRegistry);
  } catch {
    fail("channel.placeholderRegistry must be a URL");
  }
  if (!isLoopbackHost(placeholder.hostname)) {
    fail(`channel.placeholderRegistry must be a loopback URL so a stray publish cannot leave the machine (got ${placeholder.href})`);
  }
  const privateHosts = channel.privateHosts ?? [];
  if (!Array.isArray(privateHosts)) fail("channel.privateHosts must be an array of host names");
  for (const host of privateHosts) {
    if (typeof host !== "string" || !/^[a-z0-9.-]+$/.test(host)) fail(`channel.privateHosts: ${JSON.stringify(host)} is not a bare host name`);
    if (PUBLIC_REGISTRY_HOSTS.includes(host)) fail(`channel.privateHosts: ${host} is a public registry`);
  }

  const links = raw.links ?? {};
  for (const key of ["docs", "homepage", "issues", "repository"]) {
    if (links[key] === undefined) continue;
    const verdict = ownedHttpsUrl(links[key]);
    if (key === "repository") {
      if (!/^https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(links[key])) {
        fail(`links.repository: ${JSON.stringify(links[key])} must be a public https://github.com/<org>/<repo> URL`);
      }
    } else if (key === "issues") {
      const githubIssues = /^https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+\/issues$/.test(links[key]);
      if (!verdict.ok && !githubIssues) {
        fail(`links.issues: ${verdict.reason}`);
      }
    } else if (!verdict.ok) {
      fail(`links.${key}: ${verdict.reason}`);
    }
  }
  if (links.docs === undefined) fail("links.docs must name the public documentation URL every published package links to");

  const releaseServer = raw.releaseServer ?? {};
  if (typeof releaseServer.baseUrl !== "string") fail("releaseServer.baseUrl must be a string (empty: no release server, and the installer refuses to run)");
  if (releaseServer.baseUrl !== "") {
    const verdict = ownedHttpsUrl(releaseServer.baseUrl);
    if (!verdict.ok) fail(`releaseServer.baseUrl: ${verdict.reason}`);
  }

  const ship = raw.ship ?? {};
  if (!WORKSPACE.test(ship.cli ?? "")) fail("ship.cli must be the workspace name of the CLI, e.g. @omega/cli");
  if (!Array.isArray(ship.libraries) || ship.libraries.some((name) => !WORKSPACE.test(name))) {
    fail("ship.libraries must list workspace names like @omega/core");
  }
  // `omega init` in a published CLI writes a project that depends on the published core library.
  if (!ship.libraries.includes("@omega/core")) fail("ship.libraries must include @omega/core (projects generated by omega init depend on it)");

  const derived = new Set([npm, ...ship.libraries.map((name) => `${npm}-${shortName(name)}`)]);
  for (const name of raw.defensive?.npm ?? []) {
    if (!NPM_ANY.test(name)) fail(`defensive.npm: ${JSON.stringify(name)} is not a valid npm name`);
    if (derived.has(name)) fail(`defensive.npm: ${name} is a name we ship, not a neighbour`);
  }
  for (const name of raw.defensive?.pypi ?? []) {
    if (!PYPI_NAME.test(name)) fail(`defensive.pypi: ${JSON.stringify(name)} is not a valid PyPI name`);
  }
  return Object.freeze(raw);
}

/** Load and validate the config (the default file, or another for tests and for another release line). */
export function loadDistribution(file = DISTRIBUTION_FILE) {
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`cannot read ${file}: ${error.message}`);
  }
  return validateDistribution(raw);
}

/** `@omega/core` -> `core`. */
export function shortName(workspaceName) {
  if (!WORKSPACE.test(workspaceName)) throw new Error(`not an @omega workspace name: ${workspaceName}`);
  return workspaceName.slice("@omega/".length);
}

/** The name a workspace package is published under. */
export function publishedNpmName(dist, workspaceName) {
  if (workspaceName === dist.ship.cli) return dist.names.npm;
  return `${dist.names.npm}-${shortName(workspaceName)}`;
}

/** The npm scope of every published package, e.g. `@future-agi`. */
export function npmScope(dist) {
  return dist.names.npm.slice(0, dist.names.npm.indexOf("/"));
}

/** The public documentation site root (links.docs); core builds page links under it. */
export function docsUrl(dist) {
  return dist.links.docs;
}

/** The page every published package's homepage and README link to: links.homepage, else links.docs. */
export function homepageUrl(dist) {
  return dist.links.homepage ?? dist.links.docs;
}

/** The release server the curl | sh installer and the release manifest default to, or "" when none is set. */
export function releaseServerBaseUrl(dist) {
  return dist.releaseServer.baseUrl.replace(/\/+$/, "");
}

/** Every shipped workspace name mapped to its published name. */
export function npmNameMap(dist) {
  const map = new Map([[dist.ship.cli, dist.names.npm]]);
  for (const name of dist.ship.libraries) map.set(name, publishedNpmName(dist, name));
  return map;
}

/**
 * Map a module specifier to its published form: `@omega/core/testing` -> `@future-agi/omega-core/testing`.
 * Any @omega/* package that is not shipped is an error: a published file must never import a name a
 * third party holds.
 */
export function mapSpecifier(dist, specifier) {
  const match = /^(@omega\/[a-z0-9][a-z0-9-]*)(\/.*)?$/.exec(specifier);
  if (!match) return specifier;
  const map = npmNameMap(dist);
  const published = map.get(match[1]);
  if (published === undefined) {
    throw new Error(`${specifier} is not a shipped package (ship.libraries); a published file cannot import it`);
  }
  return `${published}${match[2] ?? ""}`;
}

/** Is a registry URL one this pipeline may publish to? Loopback, or a configured private-channel host. */
export function registryVerdict(dist, registryUrl) {
  let url;
  try {
    url = new URL(registryUrl);
  } catch {
    return { allowed: false, reason: `not a URL: ${registryUrl}` };
  }
  const host = url.hostname.toLowerCase();
  if (PUBLIC_REGISTRY_HOSTS.includes(host)) {
    return { allowed: false, reason: `${host} is a public registry; the public publish belongs to the launch gate` };
  }
  if (isLoopbackHost(host)) return { allowed: true, kind: "loopback", reason: "a registry on this machine" };
  if ((dist.channel.privateHosts ?? []).includes(host)) {
    if (url.protocol !== "https:") return { allowed: false, reason: `the private channel ${host} must be reached over https` };
    return { allowed: true, kind: "private-channel", reason: `${host} is the configured private channel (OD-24)` };
  }
  return { allowed: false, reason: `${host} is neither loopback nor a configured private channel (channel.privateHosts)` };
}

/**
 * The install steps a user follows, for the docs and for Studio's install step. `registry` is the
 * channel the user was given (the private channel in S1/S2); the `.npmrc` line pins the scope to it,
 * so no other registry can answer for these names.
 */
export function installSteps(dist, { registry } = {}) {
  const scope = npmScope(dist);
  const steps = [];
  if (registry) steps.push(`npm config set ${scope}:registry ${registry}`);
  steps.push(`npm install -g ${dist.names.npm}`, "omega --help");
  return {
    cli: dist.names.npm,
    library: publishedNpmName(dist, "@omega/core"),
    scope,
    steps,
    studio: ["omega dev"]
  };
}
