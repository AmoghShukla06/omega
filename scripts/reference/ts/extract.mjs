/**
 * TypeScript extractor: package directories -> normalized reference shards (schemas/reference-model.schema.json).
 * Generic over any workspace of packages with an `exports` map; Omega is just the default.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { assignSlugs, memberAnchor, memberId, moduleId, packageId, symbolId } from "../model/ids.mjs";
import { hashesOf } from "../model/manifest.mjs";
import { enumerate } from "./collect.mjs";
import { listPackageDirs, readPackage } from "./entries.mjs";
import { packageGroup } from "./groups.mjs";
import { createProgram } from "./program.mjs";
import { describeSymbol } from "./symbol.mjs";
import { publishedReadme } from "./readme.mjs";
import { firstSentence, jsDocNodes } from "./tsdoc.mjs";

const norm = (p) => p.split(path.sep).join("/");
const ZERO = "0".repeat(40);

function gitHead(repoRoot) {
  try {
    return execFileSync("git", ["-C", repoRoot, "rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return ZERO;
  }
}

/** The leading `/** … *​/` block of an entry file when it documents the module, not its first statement. */
function moduleDoc(sf) {
  const text = sf.text.replace(/^#!.*\n/, "");
  const m = /^\s*\/\*\*([\s\S]*?)\*\//.exec(text);
  if (!m) return undefined;
  const after = text.slice(m[0].length);
  const documentsModule = /@(packageDocumentation|module)\b/.test(m[1]) || /^[ \t]*\r?\n[ \t]*\r?\n/.test(after) || /^\s*\r?\n\s*\r?\n/.test(after);
  if (!documentsModule) return undefined;
  const body = m[1].split("\n").map((l) => l.replace(/^\s*\*\s?/, "")).filter((l) => !/^\s*@(packageDocumentation|module)\b/.test(l)).join("\n").trim();
  return body ? { summary: firstSentence(body), markdown: body } : undefined;
}

function externalPackage(file) {
  const i = file.lastIndexOf("node_modules/");
  if (i === -1 || /\/typescript\/lib\//.test(file)) return undefined;
  const rest = file.slice(i + "node_modules/".length).split("/");
  return rest[0].startsWith("@") ? `${rest[0]}/${rest[1]}` : rest[0];
}

function loadEe(repoRoot) {
  const file = path.join(repoRoot, "scripts", "docs", "sdk-ee-exports.json");
  if (!existsSync(file)) return { exports: new Set(), subpaths: new Set() };
  const data = JSON.parse(readFileSync(file, "utf8"));
  return { exports: new Set(Object.keys(data.exports ?? {})), subpaths: new Set(Object.keys(data.subpaths ?? {})) };
}

/**
 * Extract shards.
 * @param {object} options
 * @param {string} options.repoRoot Absolute repository root (paths in the model are relative to it).
 * @param {string[]} [options.packageDirs] Package directories (default `<repoRoot>/packages/*`).
 * @param {string[]} [options.packages] Restrict to these package names or slugs.
 * @param {object} [options.source] Overrides for `shard.source` (id, repo, publicSourceLinks).
 * @param {string} [options.commit] The source commit to record; by default `git rev-parse HEAD` (zeros without git).
 * @returns {{ shards: object[], stats: object, diagnostics: object[] }}
 */
export function extractTypeScript({ repoRoot, packageDirs, packages: only, source = {}, commit: pinnedCommit }) {
  const all = listPackageDirs(repoRoot, packageDirs).map(readPackage);
  const packages = only?.length ? all.filter((p) => only.includes(p.name) || only.includes(p.slug)) : all;
  const { program, checker } = createProgram(repoRoot, packages);
  const { entries, edges, diagnostics: enumDiagnostics } = enumerate({ checker, program, repoRoot, packages });
  const ee = loadEe(repoRoot);

  // 1. Ids and slugs. Symbols are grouped by their canonical module.
  const byModule = new Map();
  for (const record of entries.values()) {
    const key = `${record.canonical.pkg.slug}/${record.canonical.entry.slug}`;
    if (!byModule.has(key)) byModule.set(key, []);
    byModule.get(key).push(record);
  }
  const moduleIds = new Map();
  for (const pkg of packages) {
    for (const entry of pkg.entries) {
      const mid = moduleId("typescript", pkg.slug, entry.slug);
      moduleIds.set(`${pkg.slug}/${entry.slug}`, mid);
      const children = new Set(pkg.entries.filter((e) => e.slug.startsWith(`${entry.slug}/`)).map((e) => e.slug.slice(entry.slug.length + 1).split("/")[0]));
      const records = byModule.get(`${pkg.slug}/${entry.slug}`) ?? [];
      const slugs = assignSlugs(records, children);
      for (const record of records) {
        record.slug = slugs.get(record);
        record.moduleId = mid;
        record.id = symbolId(mid, record.slug);
      }
    }
  }

  // 2. Context for the describers.
  const ctx = {
    repoRoot,
    // How the checker can spell the repository folder: as given, and with links resolved.
    repoPrefixes: [...new Set([path.resolve(repoRoot), realpathSync(repoRoot)])].map((dir) => `${norm(dir)}/`),
    checker,
    diagnostics: [],
    symbolName: "",
    packageDir: undefined,
    sourceRef(node) {
      const sf = node.getSourceFile();
      const host = ts.isVariableDeclaration(node) && node.parent?.parent && ts.isVariableStatement(node.parent.parent) ? node.parent.parent : node;
      const start = ts.isSourceFile(node) ? 0 : host.getStart(sf);
      return {
        path: norm(path.relative(repoRoot, sf.fileName)),
        line: sf.getLineAndCharacterOfPosition(start).line + 1,
        endLine: sf.getLineAndCharacterOfPosition(Math.max(start, host.end - 1)).line + 1,
      };
    },
    idOfSymbol(symbol) {
      let s = symbol;
      if (s.flags & ts.SymbolFlags.Alias) {
        try {
          s = checker.getAliasedSymbol(s);
        } catch {
          return undefined;
        }
      }
      return entries.get(s)?.id;
    },
    resolveRef(identifier) {
      const symbol = checker.getSymbolAtLocation(identifier);
      if (!symbol) return undefined;
      const target = ctx.idOfSymbol(symbol);
      if (target) return { target };
      const resolved = symbol.flags & ts.SymbolFlags.Alias ? safeAlias(checker, symbol) : symbol;
      const file = resolved?.declarations?.[0]?.getSourceFile().fileName;
      const pkg = file && externalPackage(file);
      return pkg ? { external: { package: pkg, name: identifier.text } } : undefined;
    },
    linkTarget(nameNode) {
      const right = ts.isQualifiedName(nameNode) ? nameNode.right : nameNode;
      const symbol = checker.getSymbolAtLocation(right);
      if (!symbol) return undefined;
      const direct = ctx.idOfSymbol(symbol);
      if (direct) return direct;
      const owner = symbol.declarations?.[0]?.parent;
      const ownerSymbol = owner && owner.name ? checker.getSymbolAtLocation(owner.name) : undefined;
      const ownerId = ownerSymbol && ctx.idOfSymbol(ownerSymbol);
      return ownerId ? memberId(ownerId, memberAnchor(right.text, false)) : undefined;
    },
  };

  // 3. Describe.
  const symbolsByPackage = new Map(packages.map((p) => [p.slug, []]));
  const records = [...entries.values()].filter((r) => r.id).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const record of records) {
    const described = describeSymbol(ctx, record);
    const importPaths = [...new Set(record.sites.map((s) => s.entry.importPath))].sort(
      (a, b) => (a === record.canonical.entry.importPath ? -1 : b === record.canonical.entry.importPath ? 1 : a.length - b.length || (a < b ? -1 : 1)),
    );
    const inSdk = record.sites.some((s) => s.pkg.name === "@omega/sdk");
    const isEe = (ee.exports.has(record.name) && inSdk) || (ee.subpaths.has(record.canonical.entry.subpath) && record.canonical.pkg.name === "@omega/sdk");
    const { name, kind, source: src, ...rest } = described;
    const symbol = { id: record.id, name, slug: record.slug, kind, module: record.moduleId, importPaths, ...rest, ...(isEe ? { edition: "ee" } : {}), source: src };
    symbol.hashes = hashesOf(symbol);
    symbolsByPackage.get(record.canonical.pkg.slug).push(symbol);
  }

  // 4. Shards.
  const commit = pinnedCommit ?? gitHead(repoRoot);
  const shards = packages.map((pkg) => {
    const symbols = symbolsByPackage.get(pkg.slug);
    const modules = pkg.entries.map((entry) => {
      const sf = program.getSourceFile(entry.file);
      const doc = sf ? moduleDoc(sf) : undefined;
      const count = entry.exportCount ?? 0;
      return { id: moduleIds.get(`${pkg.slug}/${entry.slug}`), slug: entry.slug, importPath: entry.importPath, ...(doc ? { summary: doc.summary, doc } : {}), symbolCount: count };
    });
    modules.sort((a, b) => (a.id < b.id ? -1 : 1));
    const readmeFile = path.join(pkg.dir, "README.md");
    const readme = existsSync(readmeFile) ? publishedReadme(readFileSync(readmeFile, "utf8"), repoRoot).trim() : "";
    const isPrivate = pkg.manifest.private === true;
    const grouping = packageGroup(pkg.name);
    const description = pkg.manifest.description ?? "";
    return {
      schemaVersion: 1,
      source: {
        id: source.id ?? "omega",
        repo: source.repo ?? "future-agi/omega",
        commit,
        publicSourceLinks: source.publicSourceLinks ?? false,
        generator: { name: "omega-reference-ts", version: "1", tool: `typescript@${ts.version}` },
      },
      package: {
        id: packageId("typescript", pkg.slug),
        language: "typescript",
        name: pkg.name,
        slug: pkg.slug,
        project: "typescript",
        ...grouping,
        ...(pkg.manifest.version ? { version: pkg.manifest.version } : {}),
        registry: { kind: isPrivate ? "none" : "npm", name: pkg.name, published: !isPrivate },
        summary: firstSentence(description) || description,
        ...(readme ? { readme: { summary: firstSentence(description), markdown: readme } } : {}),
        edition: "oss",
        status: isPrivate ? "unpublished" : "stable",
        ...(pkg.assets.length > 0 ? { assets: pkg.assets.map((a) => (a.mediaType ? a : { exportPath: a.exportPath, path: a.path })) } : {}),
      },
      modules,
      symbols,
      diagnostics: [...pkg.diagnostics, ...enumDiagnostics.filter((d) => !d.path || d.path === pkg.name || d.path.startsWith(`${pkg.name}/`))] .sort((a, b) => (`${a.code}|${a.path}|${a.symbol}` < `${b.code}|${b.path}|${b.symbol}` ? -1 : 1)),
    };
  });
  const stats = { packages: packages.length, modules: packages.reduce((n, p) => n + p.entries.length, 0), exportEdges: edges, declarations: entries.size, symbols: records.length, unresolvedEntries: packages.reduce((n, p) => n + p.diagnostics.filter((d) => d.code === "unresolved-entry").length, 0) };
  return { shards, stats, diagnostics: [...enumDiagnostics, ...ctx.diagnostics] };
}

function safeAlias(checker, symbol) {
  try {
    return checker.getAliasedSymbol(symbol);
  } catch {
    return undefined;
  }
}
