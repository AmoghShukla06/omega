import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

interface PrintedUrlsManifestModule {
  collectPrintedDocsRefs(repoRoot?: string): Array<{ file: string; ref: string }>;
  findMissingPublishedRoutes(
    refs: ReadonlyArray<{ file: string; ref: string }>,
    publishedRoutes: ReadonlyMap<string, string> | ReadonlySet<string>,
    options?: { siteOnlyAllowlist?: ReadonlySet<string> }
  ): string[];
  loadDocsRepoManifest(docsRepoDir: string): { source: string; lockCommit?: string; routes: Map<string, string> };
  loadOmegaSiteManifest(repoRoot?: string): Promise<{ source: string; routes: Map<string, string> }>;
  loadSitemapOrPagesManifest(manifestPath: string): { source: string; routes: Set<string> };
  normalizeOmegaRoute(raw: string): string;
}

const MANIFEST_MODULE_URL = pathToFileURL(path.join(fileURLToPath(new URL("../../..", import.meta.url)), "scripts/docs/printed-urls-manifest.mjs")).href;
async function loadManifestModule(): Promise<PrintedUrlsManifestModule> {
  return (await import(MANIFEST_MODULE_URL)) as PrintedUrlsManifestModule;
}
import { describe, expect, it } from "vitest";
import { OMEGA_DOCS_BASE_URL, omegaDocsUrl } from "./docs-urls.js";
import { renderFastTopLevelHelp } from "./startup-fast-path.js";
import { NO_KEY_DOCS } from "./run-key-lines.js";
import { MODEL_KEY_REFUSED_DOCS, MODEL_NETWORK_ERROR_DOCS } from "./model-network-error.js";
import { LOCAL_SUMMARY_DOCS_URL } from "./deploy-command.js";
import { DEPLOY_REFERENCE_PAGE } from "./deploy-walk-output.js";
import { STUDIO_GUIDE_URL } from "./dev/dev-human-print.js";
import { FIRST_RUN_SANDBOX_HOST_DOCS } from "./first-run-command.js";
import { MEMORY_ERASE_USER_DATA_DOCS } from "./memory-erase-command.js";

const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const PUBLIC_DOCS_ROOT = path.join(REPO_ROOT, "docs", "public-docs");

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules") continue;
      out.push(...walkTsFiles(full));
    } else if ((entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) && !entry.name.includes(".test.")) {
      out.push(full);
    }
  }
  return out;
}

describe("published Omega CLI docs URLs", () => {
  it("builds canonical extensionless /docs/omega URLs without .html", () => {
    expect(omegaDocsUrl()).toBe("https://docs.futureagi.com/docs/omega");
    expect(omegaDocsUrl("help/known-issues.html#studio")).toBe("https://docs.futureagi.com/docs/omega/help/known-issues#studio");
    expect(omegaDocsUrl("/docs/omega/reference/cli/deploy.md#local")).toBe("https://docs.futureagi.com/docs/omega/reference/cli/deploy#local");
  });

  it("prints real unified docs URLs (no legacy .html or repo-relative paths) in top-level help and error pointers", () => {
    const help = renderFastTopLevelHelp();
    expect(help).not.toContain("README.md");
    expect(help).not.toContain("docs/public-docs/");
    expect(help).toContain("https://docs.futureagi.com/docs/omega");
    expect(help).toContain("https://docs.futureagi.com/docs/omega/get-started/quickstart");
    expect(help).toContain("https://docs.futureagi.com/docs/omega/reference/sdk-api");

    const exportedUrls = [
      NO_KEY_DOCS,
      MODEL_NETWORK_ERROR_DOCS,
      MODEL_KEY_REFUSED_DOCS,
      LOCAL_SUMMARY_DOCS_URL,
      DEPLOY_REFERENCE_PAGE,
      STUDIO_GUIDE_URL,
      FIRST_RUN_SANDBOX_HOST_DOCS,
      MEMORY_ERASE_USER_DATA_DOCS,
      ...([...readFileSync(path.join(REPO_ROOT, "packages/core/src/workflow-tool-journal-warning.ts"), "utf8").matchAll(/https:\/\/docs\.futureagi\.com\/[^\s"`]+/g)].map((m) => m[0]))
    ];
    for (const url of exportedUrls) {
      expect(url.startsWith(`${OMEGA_DOCS_BASE_URL}/`), url).toBe(true);
      expect(url, url).not.toMatch(/\.html(?:#|$)/i);
      const [pagePath, anchor] = url.slice(`${OMEGA_DOCS_BASE_URL}/`.length).split("#");
      if (url !== STUDIO_GUIDE_URL) {
        const mdPath = path.join(PUBLIC_DOCS_ROOT, `${pagePath!}.md`);
        expect(existsSync(mdPath), `docs page missing for ${url}`).toBe(true);
        if (anchor) {
          const md = readFileSync(mdPath, "utf8");
          const slugs = new Set([
            ...[...md.matchAll(/^#{1,6}\s+(.+)$/gm)].map((m) => m[1]!.toLowerCase().replace(/[^a-z0-9\s-]/g, "").trim().replace(/\s+/g, "-")),
            ...[...md.matchAll(/<a\s+id="([^"]+)"/gi)].map((m) => m[1]!.toLowerCase())
          ]);
          expect(slugs.has(anchor), `anchor #${anchor} missing in ${pagePath}.md for ${url}`).toBe(true);
        }
      }
    }
    expect(STUDIO_GUIDE_URL).toBe("https://docs.futureagi.com/docs/omega/components/studio");
  });

  it("leaves zero legacy docs.futureagi.com/*.html links in CLI or core non-test sources", () => {
    const legacyHtmlLinks: string[] = [];
    for (const pkg of ["cli", "core"]) {
      for (const file of walkTsFiles(path.join(REPO_ROOT, "packages", pkg, "src"))) {
        const content = readFileSync(file, "utf8");
        const matches = content.match(/https:\/\/docs\.futureagi\.com\/[^\s"'`]*\.html/g);
        if (matches !== null) {
          for (const match of matches) {
            legacyHtmlLinks.push(`${path.relative(REPO_ROOT, file)}: ${match}`);
          }
        }
      }
    }
    expect(legacyHtmlLinks).toEqual([]);
  });

  it("points every docs URL in the sources at a published site manifest page and heading anchor (sitemap check)", async () => {
    const { collectPrintedDocsRefs, findMissingPublishedRoutes, loadDocsRepoManifest, loadOmegaSiteManifest, loadSitemapOrPagesManifest, normalizeOmegaRoute } = await loadManifestModule();
    const refs = collectPrintedDocsRefs(REPO_ROOT);
    expect(refs.length).toBeGreaterThan(20);
    const manifest: { routes: Map<string, string> } = await loadOmegaSiteManifest(REPO_ROOT);
    expect(manifest.routes.size).toBeGreaterThan(100);
    const broken: string[] = [];
    for (const { file, ref } of refs) {
      const [pagePath, anchor] = ref.split("#") as [string, string | undefined];
      const route = normalizeOmegaRoute(pagePath);
      if (UNIFIED_SITE_ONLY_PAGES.has(route)) continue;
      const page = manifest.routes.get(route);
      if (page === undefined) {
        broken.push(`${file}: ${ref} (not in published site manifest)`);
      } else if (anchor !== undefined && !anchorsOf(page).has(anchor)) {
        broken.push(`${file}: ${ref} (no #${anchor} heading)`);
      }
    }
    if (process.env.OMEGA_DOCS_DIR) {
      const docsManifest: { routes: Map<string, string> } = loadDocsRepoManifest(process.env.OMEGA_DOCS_DIR);
      broken.push(...findMissingPublishedRoutes(refs, docsManifest.routes));
    }
    if (process.env.OMEGA_DOCS_SITEMAP) {
      const sitemapManifest: { routes: Set<string> } = loadSitemapOrPagesManifest(process.env.OMEGA_DOCS_SITEMAP);
      broken.push(...findMissingPublishedRoutes(refs, sitemapManifest.routes));
    }
    expect(broken).toEqual([]);
  });

  it("verifies published route manifests across site-builder INCLUDES/EXCLUDE, docs-repo checkouts, and sitemap/pages.json files", async () => {
    const { findMissingPublishedRoutes, loadDocsRepoManifest, loadOmegaSiteManifest, loadSitemapOrPagesManifest } = await loadManifestModule();
    const siteManifest = await loadOmegaSiteManifest(REPO_ROOT);
    // INCLUDES routes outside docs/public-docs/ are published; EXCLUDE globs are not.
    expect(siteManifest.routes.has("help/changelog")).toBe(true);
    expect(siteManifest.routes.has("reference/memory/benchmarks")).toBe(false);
    expect(findMissingPublishedRoutes([{ file: "a.ts", ref: "reference/memory/benchmarks" }], siteManifest.routes)).toEqual([
      "a.ts: reference/memory/benchmarks (not in published docs manifest)"
    ]);

    const dir = mkdtempSync(path.join(tmpdir(), "omega-docs-manifest-"));
    try {
      // Synthetic future-agi/docs checkout: catches sync lag and excluded-routes.json while verifying site-owned pages.
      mkdirSync(path.join(dir, "src/pages/docs/omega/components"), { recursive: true });
      mkdirSync(path.join(dir, "src/pages/docs/omega/chat"), { recursive: true });
      mkdirSync(path.join(dir, "src/pages/docs/omega/held"), { recursive: true });
      mkdirSync(path.join(dir, "src/data"), { recursive: true });
      writeFileSync(path.join(dir, "src/pages/docs/omega/index.mdx"), "# Omega\n", "utf8");
      writeFileSync(path.join(dir, "src/pages/docs/omega/components/studio.mdx"), "# Studio\n", "utf8");
      writeFileSync(path.join(dir, "src/pages/docs/omega/chat/index.mdx"), "# Chat\n", "utf8");
      writeFileSync(path.join(dir, "src/pages/docs/omega/held/preview.mdx"), "# Held\n", "utf8");
      writeFileSync(
        path.join(dir, "src/data/excluded-routes.json"),
        JSON.stringify({ pages: [], subtrees: ["/docs/omega/held"] }),
        "utf8"
      );
      const docsManifest: { routes: Map<string, string> } = loadDocsRepoManifest(dir);
      expect(
        findMissingPublishedRoutes(
          [
            { file: "a.ts", ref: "" },
            { file: "b.ts", ref: "components/studio" },
            { file: "c.ts", ref: "chat" }
          ],
          docsManifest.routes
        )
      ).toEqual([]);
      expect(
        findMissingPublishedRoutes(
          [
            { file: "d.ts", ref: "chat/telemetry" },
            { file: "e.ts", ref: "held/preview" }
          ],
          docsManifest.routes
        )
      ).toEqual([
        "d.ts: chat/telemetry (not in published docs manifest)",
        "e.ts: held/preview (not in published docs manifest)"
      ]);

      // Synthetic sitemap.xml and api/pages.json manifests.
      const sitemapPath = path.join(dir, "sitemap-0.xml");
      writeFileSync(
        sitemapPath,
        `<?xml version="1.0" encoding="UTF-8"?><urlset><url><loc>https://docs.futureagi.com/docs/omega/</loc></url><url><loc>https://docs.futureagi.com/docs/omega/get-started/quickstart</loc></url></urlset>`,
        "utf8"
      );
      const sitemapManifest: { routes: Set<string> } = loadSitemapOrPagesManifest(sitemapPath);
      expect(findMissingPublishedRoutes([{ file: "f.ts", ref: "get-started/quickstart" }], sitemapManifest.routes)).toEqual([]);
      expect(findMissingPublishedRoutes([{ file: "g.ts", ref: "does/not-exist" }], sitemapManifest.routes)).toEqual([
        "g.ts: does/not-exist (not in published docs manifest)"
      ]);

      const pagesJsonPath = path.join(dir, "pages.json");
      writeFileSync(
        pagesJsonPath,
        JSON.stringify({ pages: [{ slug: "index" }, { slug: "deploy/run-api" }] }),
        "utf8"
      );
      const pagesManifest: { routes: Set<string> } = loadSitemapOrPagesManifest(pagesJsonPath);
      expect(findMissingPublishedRoutes([{ file: "h.ts", ref: "deploy/run-api#cancel-a-run" }], pagesManifest.routes)).toEqual([]);
      expect(findMissingPublishedRoutes([{ file: "i.ts", ref: "deploy/missing" }], pagesManifest.routes)).toEqual([
        "i.ts: deploy/missing (not in published docs manifest)"
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("links the first-run sandbox refusal to the page that holds the launch checklist", () => {
    expect(FIRST_RUN_SANDBOX_HOST_DOCS).toBe(omegaDocsUrl("get-started/project-structure-reference#the-launch-checklist"));
    expect(anchorsOf(docsPageFile("get-started/project-structure-reference")!).has("the-launch-checklist")).toBe(true);
  });

  it("points the memory erase trailer at the published guide, not a repository path", () => {
    expect(MEMORY_ERASE_USER_DATA_DOCS).toBe("https://docs.futureagi.com/docs/omega/how-to/memory/erase-a-users-data");
    expect(docsPageFile("how-to/memory/erase-a-users-data")).toBeDefined();
  });

  it("prints no repository docs paths as (docs: <page>.md) pointers in CLI or core sources", () => {
    const repoPaths: string[] = [];
    for (const pkg of ["cli", "core"]) {
      for (const file of walkTsFiles(path.join(REPO_ROOT, "packages", pkg, "src"))) {
        const content = readFileSync(file, "utf8");
        for (const match of content.matchAll(/\((?:docs|see):\s*[^\s)]+\.mdx?(?:#[^\s)]*)?\)|docs\/public-docs\/[^\s"'`]+\.md/g)) {
          const line = content.slice(content.lastIndexOf("\n", match.index) + 1, content.indexOf("\n", match.index));
          if (/^\s*(?:\*|\/\/|\/\*)/.test(line)) continue;
          repoPaths.push(`${path.relative(REPO_ROOT, file)}: ${match[0]}`);
        }
      }
    }
    expect(repoPaths).toEqual([]);
  });

  it("leaves zero bare repo-relative (docs: how-to/*.md) paths in CLI or core non-test sources", () => {
    const bareDocPaths: string[] = [];
    for (const pkg of ["cli", "core"]) {
      for (const file of walkTsFiles(path.join(REPO_ROOT, "packages", pkg, "src"))) {
        const content = readFileSync(file, "utf8");
        const matches = content.match(/\(docs:\s*(?:docs\/public-docs\/|how-to\/)[^\s)"'`]*\.md\)/g);
        if (matches !== null) {
          for (const match of matches) {
            bareDocPaths.push(`${path.relative(REPO_ROOT, file)}: ${match}`);
          }
        }
      }
    }
    expect(bareDocPaths).toEqual([]);
  });
});

/** Pages served on the unified docs site but authored outside this repository's docs tree. */
const UNIFIED_SITE_ONLY_PAGES = new Set(["components/studio"]);

/** The docs file that serves `/docs/omega/<pagePath>`, if any. */
function docsPageFile(pagePath: string): string | undefined {
  return [path.join(PUBLIC_DOCS_ROOT, `${pagePath}.md`), path.join(PUBLIC_DOCS_ROOT, pagePath, "index.md")].find((candidate) => existsSync(candidate));
}

/** The anchors a page renders: GitHub-style heading slugs plus explicit id/name attributes. */
function anchorsOf(file: string): Set<string> {
  const markdown = readFileSync(file, "utf8");
  const anchors = new Set<string>();
  let fenced = false;
  for (const line of markdown.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    if (fenced) continue;
    const heading = /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (heading !== null) anchors.add(headingSlug(heading[1]!));
  }
  for (const match of markdown.matchAll(/\b(?:id|name)="([^"]+)"/g)) anchors.add(match[1]!);
  return anchors;
}

function headingSlug(text: string): string {
  // Strip inline HTML tags until none remain, so a tag split by another tag cannot survive one pass.
  let stripped = text;
  let previous: string;
  do {
    previous = stripped;
    stripped = stripped.replace(/<[^>]+>/g, "");
  } while (stripped !== previous);
  return stripped
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");
}
