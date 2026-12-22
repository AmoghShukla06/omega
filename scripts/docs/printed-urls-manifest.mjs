#!/usr/bin/env node
/**
 * Published route manifest resolver for Omega CLI/core printed `/docs/omega/...` URLs.
 *
 * Default (offline, deterministic): builds the published Omega route set from Omega's own
 * docs site builder configuration (`docs/public-docs/site/pages.mjs` + `INCLUDES`/`EXCLUDE`
 * in `docs/public-docs/site/build.mjs`), excluding agent instruction files, `EXCLUDE` globs,
 * and empty draft pages.
 *
 * Opt-in cross-repo / published manifest modes (never access the network):
 *   - `--docs-repo <path>` or `OMEGA_DOCS_DIR`: reads `src/pages/docs/omega/**.{md,mdx}` and
 *     respects `src/data/excluded-routes.json` (plus `omega.lock.json` commit for diagnostics).
 *   - `--sitemap <path>` or `OMEGA_DOCS_SITEMAP`: reads a built `sitemap*.xml` or
 *     `api/pages.json` manifest file from disk.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { EXCLUDE, INCLUDES } from "../../docs/public-docs/site/build.mjs";
import { discoverSources, globToRegExp } from "../../docs/public-docs/site/pages.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const OMEGA_ROUTE_PREFIX = "/docs/omega";

/** Normalize a route slug under `/docs/omega/` (root is `""`, no leading/trailing slash or `/index`). */
export function normalizeOmegaRoute(raw) {
  let route = String(raw).trim();
  route = route.replace(/^https?:\/\/[^/]+/, "");
  if (route === OMEGA_ROUTE_PREFIX || route === `${OMEGA_ROUTE_PREFIX}/`) return "";
  if (route.startsWith(`${OMEGA_ROUTE_PREFIX}/`)) {
    route = route.slice(`${OMEGA_ROUTE_PREFIX}/`.length);
  }
  route = route.replace(/^\/+/, "").replace(/\/+$/, "");
  route = route.replace(/\.html$/i, "");
  if (route === "index") return "";
  if (route.endsWith("/index")) return route.slice(0, -"/index".length);
  return route;
}

/** Whether a Markdown source is an unpublished empty draft stub (matching `docs/public-docs/site/build.mjs`). */
function isEmptyDraftSource(filePath) {
  const raw = readFileSync(filePath, "utf8");
  const statusMatch = /^<!--\s*page:[^>]*\bstatus=([^\s>]+)/m.exec(raw);
  if (statusMatch?.[1] !== "draft") return false;
  const body = raw
    .replace(/^---[\s\S]*?---\s*/, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/^#\s+.*$/m, "")
    .trim();
  return body.length === 0;
}

/**
 * Load the published route manifest produced by Omega's own docs site builder (`INCLUDES`,
 * `EXCLUDE`, `exclude.mjs`, and draft filtering).
 * Returns `{ source: "omega-site-builder", routes: Map<string, string> }` mapping normalized
 * route (`""` for `/docs/omega`) to its absolute Markdown source path.
 */
export async function loadOmegaSiteManifest(repoRoot = REPO_ROOT) {
  const docsDir = path.join(repoRoot, "docs", "public-docs");
  const excludeMatchers = EXCLUDE.map((pattern) => globToRegExp(pattern));
  const isExcluded = (entry) =>
    excludeMatchers.some((re) => re.test(entry.slug) || re.test(entry.sourcePath));
  const discovered = await discoverSources({ repoRoot, docsDir, includes: INCLUDES });
  const routes = new Map();
  for (const entry of discovered) {
    if (isExcluded(entry)) continue;
    const absPath = path.join(repoRoot, entry.sourcePath);
    if (isEmptyDraftSource(absPath)) continue;
    routes.set(normalizeOmegaRoute(entry.slug), absPath);
  }
  return { source: "omega-site-builder", routes };
}

/** Load excluded `/docs/omega/...` routes from a `future-agi/docs` checkout's `src/data/excluded-routes.json`. */
function loadDocsRepoExclusions(docsRepoDir) {
  const excludedPath = path.join(docsRepoDir, "src", "data", "excluded-routes.json");
  if (!existsSync(excludedPath)) return { pages: new Set(), subtrees: [] };
  const raw = JSON.parse(readFileSync(excludedPath, "utf8"));
  const pages = new Set(
    (Array.isArray(raw.pages) ? raw.pages : [])
      .filter(
        (p) =>
          typeof p === "string" &&
          (p === OMEGA_ROUTE_PREFIX || p.startsWith(`${OMEGA_ROUTE_PREFIX}/`)),
      )
      .map((p) => normalizeOmegaRoute(p)),
  );
  const subtrees = (Array.isArray(raw.subtrees) ? raw.subtrees : [])
    .filter(
      (p) =>
        typeof p === "string" &&
        (p === OMEGA_ROUTE_PREFIX || p.startsWith(`${OMEGA_ROUTE_PREFIX}/`)),
    )
    .map((p) => normalizeOmegaRoute(p));
  return { pages, subtrees };
}

function isExcludedByDocsRepo(route, exclusions) {
  if (exclusions.pages.has(route)) return true;
  for (const subtree of exclusions.subtrees) {
    if (subtree === "" || route === subtree || route.startsWith(`${subtree}/`)) return true;
  }
  return false;
}

/**
 * Load the published `/docs/omega/...` route manifest from a local `future-agi/docs` checkout
 * (`src/pages/docs/omega/**.{md,mdx}` minus `src/data/excluded-routes.json`).
 */
export function loadDocsRepoManifest(docsRepoDir) {
  const root = path.resolve(docsRepoDir);
  const omegaPagesDir = path.join(root, "src", "pages", "docs", "omega");
  if (!existsSync(omegaPagesDir)) {
    throw new Error(`OMEGA_DOCS_DIR does not contain src/pages/docs/omega: ${root}`);
  }
  const exclusions = loadDocsRepoExclusions(root);
  const routes = new Map();
  function walk(dir, prefix) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, `${prefix}${entry.name}/`);
      } else if (entry.name.endsWith(".mdx") || entry.name.endsWith(".md")) {
        const stem = entry.name.replace(/\.mdx?$/, "");
        const route = normalizeOmegaRoute(stem === "index" ? prefix : `${prefix}${stem}`);
        if (!isExcludedByDocsRepo(route, exclusions)) {
          routes.set(route, full);
        }
      }
    }
  }
  walk(omegaPagesDir, "");
  let lockCommit;
  const lockPath = path.join(root, "omega.lock.json");
  if (existsSync(lockPath)) {
    try {
      const lock = JSON.parse(readFileSync(lockPath, "utf8"));
      if (typeof lock.commit === "string") lockCommit = lock.commit;
    } catch {
      // Ignore malformed optional lock metadata.
    }
  }
  return { source: `docs-repo:${root}`, lockCommit, routes };
}

/**
 * Load published `/docs/omega/...` routes from a built `sitemap*.xml` or Omega `api/pages.json`.
 * Returns `{ source, routes: Set<string> }`.
 */
export function loadSitemapOrPagesManifest(manifestPath) {
  const resolved = path.resolve(manifestPath);
  if (!existsSync(resolved)) {
    throw new Error(`Published docs manifest not found: ${resolved}`);
  }
  const raw = readFileSync(resolved, "utf8");
  const routes = new Set();
  if (resolved.endsWith(".json") || raw.trimStart().startsWith("{")) {
    const parsed = JSON.parse(raw);
    const pages = Array.isArray(parsed.pages) ? parsed.pages : [];
    for (const page of pages) {
      if (typeof page?.slug === "string") {
        routes.add(normalizeOmegaRoute(page.slug));
      } else if (typeof page?.url === "string" && page.url.includes(OMEGA_ROUTE_PREFIX)) {
        routes.add(normalizeOmegaRoute(page.url));
      }
    }
  } else {
    for (const match of raw.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)) {
      const loc = match[1];
      if (loc && (loc.includes(`${OMEGA_ROUTE_PREFIX}/`) || loc.endsWith(OMEGA_ROUTE_PREFIX))) {
        routes.add(normalizeOmegaRoute(loc));
      }
    }
  }
  if (routes.size === 0) {
    throw new Error(`No /docs/omega routes found in manifest: ${resolved}`);
  }
  return { source: `manifest:${resolved}`, routes };
}

function walkNonTestTsFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules") continue;
      out.push(...walkNonTestTsFiles(full));
    } else if (
      (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) &&
      !entry.name.includes(".test.")
    ) {
      out.push(full);
    }
  }
  return out;
}

/** Collect every `/docs/omega/...` URL literal and `omegaDocsUrl("...")` argument in non-test package sources. */
export function collectPrintedDocsRefs(repoRoot = REPO_ROOT) {
  const refs = [];
  const packagesDir = path.join(repoRoot, "packages");
  for (const pkg of readdirSync(packagesDir)) {
    const src = path.join(packagesDir, pkg, "src");
    if (!existsSync(src)) continue;
    for (const file of walkNonTestTsFiles(src)) {
      const content = readFileSync(file, "utf8");
      const rel = path.relative(repoRoot, file);
      for (const match of content.matchAll(
        /https:\/\/docs\.futureagi\.com\/docs\/omega([^\s"'`)<>\]]*)/g,
      )) {
        refs.push({ file: rel, ref: (match[1] ?? "").replace(/^\//, "").replace(/[.,;:]+$/, "") });
      }
      for (const match of content.matchAll(/omegaDocsUrl\("([^"]*)"\)/g)) {
        refs.push({ file: rel, ref: match[1] ?? "" });
      }
    }
  }
  return refs;
}

/**
 * Verify every printed `/docs/omega/...` ref against a published route set (Map or Set of routes).
 * Returns an array of human-readable violation strings (empty when all routes are published).
 */
export function findMissingPublishedRoutes(refs, publishedRoutes, options = {}) {
  const siteOnlyAllowlist = options.siteOnlyAllowlist ?? new Set();
  const hasRoute =
    publishedRoutes instanceof Map
      ? (route) => publishedRoutes.has(route)
      : (route) => publishedRoutes.has(route);
  const broken = [];
  for (const { file, ref } of refs) {
    const [rawPage] = ref.split("#");
    const route = normalizeOmegaRoute(rawPage ?? "");
    if (siteOnlyAllowlist.has(route)) continue;
    if (!hasRoute(route)) {
      broken.push(`${file}: ${ref || "/docs/omega"} (not in published docs manifest)`);
    }
  }
  return broken;
}

async function runCli(argv) {
  let docsRepo = process.env.OMEGA_DOCS_DIR || "";
  let sitemap = process.env.OMEGA_DOCS_SITEMAP || "";
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--docs-repo" && argv[i + 1]) {
      docsRepo = argv[++i];
    } else if (arg === "--sitemap" && argv[i + 1]) {
      sitemap = argv[++i];
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: node scripts/docs/printed-urls-manifest.mjs [--docs-repo <path>] [--sitemap <path>]",
      );
      return 0;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  const refs = collectPrintedDocsRefs(REPO_ROOT);
  const broken = [];
  if (docsRepo) {
    const manifest = loadDocsRepoManifest(docsRepo);
    const missing = findMissingPublishedRoutes(refs, manifest.routes);
    if (missing.length > 0) {
      const lockNote = manifest.lockCommit
        ? ` (omega.lock.json=${manifest.lockCommit.slice(0, 12)})`
        : "";
      console.error(
        `printed-urls: ${missing.length} route(s) missing from ${manifest.source}${lockNote}:`,
      );
      for (const line of missing) console.error(`  - ${line}`);
      broken.push(...missing);
    } else {
      console.log(
        `printed-urls: OK (${refs.length} refs verified against ${manifest.routes.size} routes in ${manifest.source})`,
      );
    }
  } else if (sitemap) {
    const manifest = loadSitemapOrPagesManifest(sitemap);
    const missing = findMissingPublishedRoutes(refs, manifest.routes);
    if (missing.length > 0) {
      console.error(`printed-urls: ${missing.length} route(s) missing from ${manifest.source}:`);
      for (const line of missing) console.error(`  - ${line}`);
      broken.push(...missing);
    } else {
      console.log(
        `printed-urls: OK (${refs.length} refs verified against ${manifest.routes.size} routes in ${manifest.source})`,
      );
    }
  } else {
    const manifest = await loadOmegaSiteManifest(REPO_ROOT);
    const missing = findMissingPublishedRoutes(refs, manifest.routes, {
      siteOnlyAllowlist: new Set(["components/studio"]),
    });
    if (missing.length > 0) {
      console.error(`printed-urls: ${missing.length} route(s) missing from ${manifest.source}:`);
      for (const line of missing) console.error(`  - ${line}`);
      broken.push(...missing);
    } else {
      console.log(
        `printed-urls: OK (${refs.length} refs verified against ${manifest.routes.size} published Omega routes)`,
      );
    }
  }
  return broken.length === 0 ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const code = await runCli(process.argv.slice(2));
  process.exit(code);
}
