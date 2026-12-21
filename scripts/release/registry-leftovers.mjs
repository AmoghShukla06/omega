#!/usr/bin/env node
// What an anonymous user sees on the public registries, checked against what Omega releases: every
// published npm package (release/distribution.json, all 32) and the omega-* repositories of the
// `futureagi` Docker Hub organisation. It reads only public documents, with no credentials, and changes
// nothing; the cleanup it names needs the owner's npm and Docker Hub accounts (scripts/release/README.md,
// "Public registries hold only releases").
//
//   node scripts/release/registry-leftovers.mjs [--json true] [--npm-registry <url>] [--docker-hub <url>]
//
// A leftover is:
// - an npm version that is not a release (x.y.z with x >= 1 and no pre-release part) and is not
//   deprecated, for example the 0.0.0-stage rehearsal build. The owner's 0.0.0 bootstrap placeholder
//   (docs/maintainers/CI-SECURITY.md, owner step 4) passes once it is deprecated, as that step says;
// - a dist-tag that points at a version that is not a release;
// - a Docker Hub repository named omega* that is not one of the published image names (PUBLISHED_IMAGES:
//   the five .github/workflows/docker-publish.yml pushes to GHCR, which the futureagi organisation also
//   carries on Docker Hub; nothing in this repository pushes to Docker Hub), for example omega-cliatest;
// - a tag on one of those five Docker Hub repositories that is neither a release version nor `latest`,
//   so a test build pushed under a published name is not passed as clean.
// Exit 0 nothing left over; 1 leftovers (each with the command or page that removes it); 2 usage, or a
// registry that did not answer (fail closed: an unread registry is never reported clean).
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseFlags } from "../ci/publish/lib.mjs";
import { loadDistribution, npmNameMap, PUBLIC_NPM_REGISTRY } from "./coordinates.mjs";

export const DOCKER_HUB_API = "https://hub.docker.com/v2/";
export const DOCKER_HUB_ORG = "futureagi";
export const PUBLISHED_IMAGES = Object.freeze(["omega-cli", "omega-server", "omega-studio", "omega-sandbox", "omega-computer"]);
export const DEPRECATION_MESSAGE = "Not a release (staging or placeholder build). Install the latest release: npm i @future-agi/omega@latest";
const RELEASE = /^([1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const TIMEOUT_MS = 20_000;

/** True for a version a user should install: x.y.z, x >= 1, no pre-release or build part. */
export function isReleaseVersion(version) {
  return RELEASE.test(String(version));
}

/** The published npm name of every package the release ships, sorted. */
export function publishedPackages(dist) {
  return [...new Set(npmNameMap(dist).values())].sort();
}

/**
 * The leftovers in one package's registry document (`GET <registry>/<name>`). Pure.
 * Returns [{ kind: "version", name, version } | { kind: "dist-tag", name, tag, version }].
 */
export function npmLeftovers(name, doc) {
  if (!doc || typeof doc !== "object" || typeof doc.versions !== "object" || doc.versions === null) {
    throw new Error(`${name}: the registry document has no versions object`);
  }
  const found = [];
  for (const [version, manifest] of Object.entries(doc.versions)) {
    if (isReleaseVersion(version)) continue;
    const deprecated = typeof manifest?.deprecated === "string" && manifest.deprecated.trim() !== "";
    if (!deprecated) found.push({ kind: "version", name, version });
  }
  for (const [tag, version] of Object.entries(doc["dist-tags"] ?? {})) {
    if (!isReleaseVersion(version)) found.push({ kind: "dist-tag", name, tag, version });
  }
  return found;
}

/** The omega-* repository names on Docker Hub that are not published images. Pure. */
export function dockerLeftovers(repositoryNames, published = PUBLISHED_IMAGES) {
  const keep = new Set(published);
  return [...new Set(repositoryNames)]
    .filter((name) => /^omega[-_]?/.test(name) && !keep.has(name))
    .sort()
    .map((name) => ({ kind: "docker", repository: `${DOCKER_HUB_ORG}/${name}` }));
}

/** The tags of a published image's Docker Hub repository that are neither a release nor `latest`. Pure. */
export function dockerTagLeftovers(name, tags) {
  return [...new Set(tags)]
    .filter((tag) => tag !== "latest" && !isReleaseVersion(tag))
    .sort()
    .map((tag) => ({ kind: "docker-tag", repository: `${DOCKER_HUB_ORG}/${name}`, tag }));
}

/** The owner's command (or page) that removes one leftover. Pure. */
export function remedy(leftover) {
  if (leftover.kind === "version") return `npm deprecate "${leftover.name}@${leftover.version}" "${DEPRECATION_MESSAGE}"`;
  if (leftover.kind === "dist-tag") return `npm dist-tag rm ${leftover.name} ${leftover.tag}`;
  if (leftover.kind === "docker-tag") return `delete the tag ${leftover.tag} at https://hub.docker.com/repository/docker/${leftover.repository}/tags`;
  return `delete https://hub.docker.com/repository/docker/${leftover.repository}/settings (or make it private)`;
}

function describe(leftover) {
  if (leftover.kind === "version") return `npm ${leftover.name}@${leftover.version} is not a release and is not deprecated`;
  if (leftover.kind === "dist-tag") return `npm ${leftover.name} dist-tag ${leftover.tag} points at ${leftover.version}, which is not a release`;
  if (leftover.kind === "docker-tag") return `Docker Hub ${leftover.repository}:${leftover.tag} is not a release tag (x.y.z or latest)`;
  return `Docker Hub ${leftover.repository} is public and is not a published image (${PUBLISHED_IMAGES.join(", ")})`;
}

/** GET a public JSON document with no credentials; throws naming the URL when it does not answer 200. */
async function getJson(url, fetchImpl) {
  let response;
  try {
    response = await fetchImpl(url, { headers: { accept: "application/json" }, redirect: "follow", signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (error) {
    throw new Error(`${url} did not answer: ${error.message}`);
  }
  if (response.status !== 200) throw new Error(`${url} answered HTTP ${response.status}`);
  try {
    return await response.json();
  } catch (error) {
    throw new Error(`${url} did not return JSON: ${error.message}`);
  }
}

/** Every `name` of a Docker Hub list (`path` under the API base), following its `next` pages on the same origin. */
async function dockerHubNames(apiBase, listPath, fetchImpl) {
  const base = new URL(apiBase.endsWith("/") ? apiBase : `${apiBase}/`);
  const names = [];
  let url = new URL(`${listPath}?page_size=100`, base).href;
  for (let page = 0; url; page += 1) {
    if (page >= 50) throw new Error(`${apiBase} returned more than 50 pages for ${listPath}`);
    const body = await getJson(url, fetchImpl);
    if (!Array.isArray(body?.results)) throw new Error(`${url} has no results array`);
    for (const item of body.results) if (typeof item?.name === "string") names.push(item.name);
    if (!body.next) break;
    const next = new URL(body.next, url);
    if (next.origin !== base.origin) throw new Error(`${url} pointed its next page at another origin (${next.origin})`);
    url = next.href;
  }
  return names;
}

/** Read the registries and return { packages, leftovers }. Throws when a registry does not answer. */
export async function checkRegistries({ dist = loadDistribution(), npmRegistry = PUBLIC_NPM_REGISTRY, dockerHub = DOCKER_HUB_API, fetchImpl = fetch } = {}) {
  const registry = npmRegistry.endsWith("/") ? npmRegistry : `${npmRegistry}/`;
  const packages = publishedPackages(dist);
  const leftovers = [];
  for (const name of packages) {
    const doc = await getJson(new URL(name.replaceAll("/", "%2f"), registry).href, fetchImpl);
    leftovers.push(...npmLeftovers(name, doc));
  }
  const repositories = await dockerHubNames(dockerHub, `repositories/${DOCKER_HUB_ORG}/`, fetchImpl);
  leftovers.push(...dockerLeftovers(repositories));
  for (const name of PUBLISHED_IMAGES.filter((image) => repositories.includes(image))) {
    leftovers.push(...dockerTagLeftovers(name, await dockerHubNames(dockerHub, `repositories/${DOCKER_HUB_ORG}/${name}/tags/`, fetchImpl)));
  }
  return { packages, leftovers };
}

async function main() {
  let flags;
  try {
    flags = parseFlags(process.argv.slice(2), [], ["json", "npm-registry", "docker-hub"]);
  } catch (error) {
    console.error(`registry-leftovers: ${error.message}`);
    process.exit(2);
  }
  let result;
  try {
    result = await checkRegistries({ npmRegistry: flags["npm-registry"] ?? PUBLIC_NPM_REGISTRY, dockerHub: flags["docker-hub"] ?? DOCKER_HUB_API });
  } catch (error) {
    console.error(`registry-leftovers: ${error.message}; nothing was judged clean`);
    process.exit(2);
  }
  const { packages, leftovers } = result;
  if (flags.json === "true") {
    console.log(JSON.stringify({ packages: packages.length, leftovers: leftovers.map((item) => ({ ...item, remedy: remedy(item) })) }, null, 2));
  } else {
    console.log(`registry-leftovers: read ${packages.length} npm packages and the ${DOCKER_HUB_ORG} Docker Hub organisation anonymously`);
    for (const item of leftovers) console.log(`- ${describe(item)}\n    ${remedy(item)}`);
    console.log(leftovers.length === 0 ? "registry-leftovers: only release versions and published images are public" : `registry-leftovers: ${leftovers.length} leftover(s); the owner removes them with the commands above`);
  }
  process.exit(leftovers.length === 0 ? 0 : 1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
