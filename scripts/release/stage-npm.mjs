// Stage Omega's npm packages under their published names, ready for `npm pack`.
//
// Inputs are the built workspace (`pnpm build`, then `node packages/cli/scripts/bundle.mjs`). Each
// shipped library is copied from its `files` whitelist (minus source maps, tests and the paths a `!`
// entry in that list excludes, as `npm pack` reads it), its manifest is
// rewritten from release/distribution.json (name, exact-version dependencies on the other staged
// packages, provenance-ready repository metadata, and a loopback `publishConfig.registry` unless public
// staging is explicit). Its module specifiers are rewritten (rewrite-specifiers.mjs). The CLI is the self-contained bundle
// under its published name, and its manifest carries the release identity (`omegaRelease`: the published
// name of every shipped package), which the CLI reads at run time: `omega update` knows npm installed it,
// and `omega init` generates projects that depend on the published core library, not on a workspace
// name. Every staged package keeps its reviewed README with release coordinates rewritten, so no shipped
// text tells a reader to install a third-party name, and no shipped string generates code under one;
// `lintStagedText` enforces both.

import { existsSync } from "node:fs";
import { cp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { homepageUrl, installSteps, mapSpecifier, npmNameMap, npmScope, publishedNpmName, shortName, stagingRegistry } from "./coordinates.mjs";
import { HELD_NAME_WARNING, isBrowserAsset, lintStagedText } from "./held-text-lint.mjs";
import { isSourceFile, moduleSpecifiers, rewriteGuidance, rewriteMentions, rewriteProse, rewriteText } from "./rewrite-specifiers.mjs";
import { checkLoadSites, loadSitesReport, OPTIONAL_PEERS, shippedFileKind } from "./load-sites.mjs";
import { checkRuntimeLoads } from "./runtime-imports.mjs";
import { requireThirdPartyNotices } from './third-party-notices.mjs';
import { preparePackageBins } from '../lib/package-bins.mjs';
import { packageReadme } from './package-readme.mjs';

export { HELD_NAME_WARNING, HELD_TEXT_OWED, blankComments, heldNameUses, isBrowserAsset, lintStagedText, lintText } from "./held-text-lint.mjs";

const DEFAULT_FILES = ["dist", "README.md", "LICENSE"];

/**
 * The Node every staged package declares: the 22.18.0 floor of release/support-matrix.json. `node:sqlite`
 * ships without a flag from 22.13 (docs/public-docs/get-started/installation.md), and loading TypeScript
 * with plain `node` (what `omega dev` does for a TypeScript project) needs Node's type stripping, on by
 * default from 22.18, so a package that declared less would install on a Node it cannot run on.
 */
export const NODE_ENGINES = ">=22.18.0";
export const NODE_TYPE_STRIPPING = "22.18";
const DROPPED = [/\.map$/, /\.test\.[cm]?[jt]sx?$/, /\.test\.d\.[cm]?ts$/, /(^|\/)\.DS_Store$/];

async function exists(file) {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

async function walk(dir, base = dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(full, base)));
    else if (entry.isFile()) out.push(path.relative(base, full).split(path.sep).join("/"));
  }
  return out.sort();
}

/**
 * A `!` entry in a manifest's `files` list (`"!dist/memory-dev-loop.*"`), as a test on a path relative
 * to the package root. `npm pack` reads these as exclusions; staging copies each positive entry, so it
 * applies them itself, with the gitignore-style subset this repo uses: `*` and `?` stay inside one
 * path segment, `**` crosses them, a pattern with no inner `/` matches at any depth, a leading `/` or
 * `./` anchors it at the package root, and a match on a directory excludes everything under it. Brace
 * and bracket expressions are read as literal text.
 */
export function filesExclusion(entry) {
  const glob = entry.slice(1).replace(/\/+$/, "").replace(/^\.?\/+/, "");
  const anchored = /^\.?\//.test(entry.slice(1)) || glob.includes("/");
  let source = "";
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index];
    if (char === "*" && glob[index + 1] === "*") {
      source += ".*";
      index += 1;
    } else if (char === "*") source += "[^/]*";
    else if (char === "?") source += "[^/]";
    else source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  const pattern = new RegExp(`^${anchored ? "" : "(?:.*/)?"}${source}(?:/.*)?$`);
  return (relative) => pattern.test(relative);
}

function workspaceDirOf(repoRoot, workspaceName) {
  return path.join(repoRoot, "packages", shortName(workspaceName));
}

/**
 * homepage, bugs and repository, from release/distribution.json `links` only. A workspace manifest's
 * own fields are never copied: they name the internal repository, which a reader cannot open.
 * `repository` and `bugs` are omitted until the config names a public repository and tracker.
 */
/** Ensure every conditional export entry with an `import` target also exposes a `default` fallback (for tsx / CJS consumers on Node 22.18+). */
export function ensureDefaultExportConditions(exportsMap) {
  if (!exportsMap || typeof exportsMap !== "object" || Array.isArray(exportsMap)) return exportsMap;
  const out = {};
  for (const [key, value] of Object.entries(exportsMap)) {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const normalized = ensureDefaultExportConditions(value);
      if (typeof normalized.import === "string" && normalized.default === undefined) {
        out[key] = { ...normalized, default: normalized.import };
      } else {
        out[key] = normalized;
      }
    } else {
      out[key] = value;
    }
  }
  return out;
}

export function linkFields(dist, workspaceDir, repoRoot) {
  const directory = path.relative(repoRoot, workspaceDir).split(path.sep).join("/");
  const links = dist.links;
  return {
    homepage: homepageUrl(dist),
    ...(links.issues ? { bugs: links.issues } : {}),
    ...(links.repository ? { repository: { type: "git", url: `git+${links.repository}.git`, directory } } : {})
  };
}

/**
 * Add a `default` condition mirroring `import` on object export entries that only declare `import`
 * (and no `require` or `default`), so Node 22.18+ CommonJS `require()` can load synchronous ESM
 * packages via native `require(esm)` without ERR_PACKAGE_PATH_NOT_EXPORTED.
 */
export function withNodeCjsFallback(exportsMap) {
  if (!exportsMap || typeof exportsMap !== "object" || Array.isArray(exportsMap)) return exportsMap;
  const out = {};
  for (const [key, value] of Object.entries(exportsMap)) {
    if (value && typeof value === "object" && !Array.isArray(value) && typeof value.import === "string" && value.default === undefined && value.require === undefined) {
      out[key] = { ...value, default: value.import };
    } else {
      out[key] = value;
    }
  }
  return out;
}

function mapDependencies(dist, deps, version, field) {
  if (!deps) return undefined;
  const out = {};
  for (const [name, range] of Object.entries(deps)) {
    if (name.startsWith("@omega/")) {
      if (!String(range).startsWith("workspace:")) throw new Error(`${field}.${name} must be a workspace dependency (got ${range})`);
      out[mapSpecifier(dist, name)] = version;
    } else {
      if (String(range).startsWith("workspace:")) throw new Error(`${field}.${name} is a workspace range on a non-Omega name`);
      out[name] = range;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** The full source README on the public repository, when one is declared (else the page links the docs only). */
export function fullReadmeUrl(dist, workspaceDir, repoRoot) {
  if (!dist.links.repository) return undefined;
  const directory = path.relative(repoRoot, workspaceDir).split(path.sep).join("/");
  return `${dist.links.repository}/blob/main/${directory}/README.md`;
}

/** The README every staged package ships: what it is, how to install it, where the docs are. */
export function stagedReadme(dist, { published, description, kind, homepage, publicRegistry = false }) {
  const steps = installSteps(dist, { registry: "<your Omega package channel>" });
  const install =
    kind === "cli"
      ? [`npm config set ${steps.scope}:registry <your Omega package channel>`, `npm install -g ${published}`, "omega --help", "omega dev    # Omega Studio for the project in this directory"]
      : [`npm config set ${steps.scope}:registry <your Omega package channel>`, `npm install ${published}`];
  if (publicRegistry === true) install.shift(); // Public npm needs no private-channel configuration.
  return [
    `# ${published}`,
    "",
    description ?? "",
    "",
    "## Install",
    "",
    "```sh",
    ...install,
    "```",
    "",
    `Release package coordinates use the \`${steps.scope}\` scope. ${HELD_NAME_WARNING}`,
    "",
    `Requires Node.js ${NODE_ENGINES.replace(/^>=/, "")} or later; loading TypeScript with plain \`node\`, as \`omega dev\` does for a TypeScript project, needs ${NODE_TYPE_STRIPPING} or later. Documentation: ${homepage}`,
    ""
  ].join("\n");
}

/**
 * Every place a staged package's JavaScript loads code at run time. The CLI is checked whole by
 * load-sites.mjs: every load goes through its one resolver or names a builtin, a file it ships or the
 * optional peer. A library, which its user installs among their own packages, gets runtime-imports.mjs:
 * no literal under a held name, and every computed load a reviewed one. Declaration files load nothing;
 * the Studio page's browser assets run in a browser, where no node_modules exists to resolve from.
 */
export async function stagedRuntimeLoads(stageDir, { artifact }) {
  const files = {};
  const shipped = await walk(stageDir);
  for (const file of shipped) {
    if (isBrowserAsset(file)) continue;
    // For the CLI artifact, load-sites.mjs classifies isolated bridge runtimes ("node-bridge",
    // "python-bridge") and browser assets separately from CLI "js" and "shell" code; only feed
    // CLI "js"/"shell" files to checkLoadSites so node_runtime/ user-project loaders aren't scanned
    // as CLI self-imports while unknown node_runtime/* files still fail shippedFileKind() in checkLoadSites.
    const kind = artifact === "cli" ? shippedFileKind(file) : undefined;
    if (artifact === "cli" ? (kind === "js" || kind === "shell") : /\.[cm]?js$/.test(file)) {
      files[file] = await readFile(path.join(stageDir, file), "utf8");
    }
  }
  if (artifact === "cli") {
    const { problems, ...summary } = loadSitesReport(checkLoadSites(files, { shipped, everyRowUsed: true }));
    return { problems, summary: { files: Object.keys(files).length, ...summary } };
  }
  const { problems, sites } = checkRuntimeLoads(files, { artifact });
  const computed = sites.filter((site) => site.literal === undefined);
  return { problems, summary: { files: Object.keys(files).length, sites: sites.length, computed: computed.map((site) => `${site.module} ${site.call}(${site.argument})`) } };
}

/**
 * The release identity the staged CLI carries (read by packages/cli/src/release-identity.ts): every
 * shipped package's published name, keyed by its workspace short name (`cli`, `core`, ...).
 */
export function releaseIdentityField(dist) {
  return { schemaVersion: 1, published: Object.fromEntries([...npmNameMap(dist)].map(([workspace, published]) => [shortName(workspace), published])) };
}

/** Stage one library. Returns what changed, for the release manifest. */
export async function stageLibrary(dist, { repoRoot, workspaceName, version, outDir, publicRegistry = false }) {
  const workspaceDir = workspaceDirOf(repoRoot, workspaceName);
  const manifest = JSON.parse(await readFile(path.join(workspaceDir, "package.json"), "utf8"));
  if (manifest.name !== workspaceName) throw new Error(`${workspaceDir}/package.json is ${manifest.name}, expected ${workspaceName}`);
  const published = publishedNpmName(dist, workspaceName);
  const stageDir = path.join(outDir, shortName(workspaceName));
  await rm(stageDir, { recursive: true, force: true });
  await mkdir(stageDir, { recursive: true });

  const listed = (manifest.files ?? DEFAULT_FILES).filter((entry) => entry !== "README.md");
  const whitelist = listed.filter((entry) => !entry.startsWith("!"));
  const excluded = listed.filter((entry) => entry.startsWith("!")).map(filesExclusion);
  for (const entry of whitelist) {
    const from = path.join(workspaceDir, entry);
    if (!(await exists(from))) {
      if (entry === "LICENSE") continue;
      throw new Error(`${workspaceName}: "${entry}" from its files list does not exist; build it first`);
    }
    await cp(from, path.join(stageDir, entry), {
      recursive: true,
      filter: (source) => {
        const relative = path.relative(workspaceDir, source).split(path.sep).join("/");
        return !DROPPED.some((pattern) => pattern.test(source.split(path.sep).join("/"))) && !excluded.some((exclude) => exclude(relative));
      }
    });
  }
  if (!(await exists(path.join(stageDir, "LICENSE")))) await cp(path.join(repoRoot, "LICENSE"), path.join(stageDir, "LICENSE"));

  let changed = 0;
  let labels = 0;
  const prose = { comments: 0, strings: 0 };
  const specifiers = new Map();
  for (const file of await walk(stageDir)) {
    if (!isSourceFile(file)) continue;
    const full = path.join(stageDir, file);
    const original = await readFile(full, "utf8");
    // A browser bundle's bytes are recorded in its asset manifest, so it is never edited here; the
    // lint below still reads it, and a held name in it fails the staging.
    if (isBrowserAsset(file)) {
      if (moduleSpecifiers(original).some((entry) => entry.specifier.startsWith("@omega/"))) throw new Error(`${workspaceName}: the browser bundle ${file} imports an @omega/ name`);
      continue;
    }
    const result = rewriteText(dist, original);
    const readable = rewriteProse(dist, result.text, file);
    const guided = rewriteGuidance(dist, readable.text, file);
    prose.comments += readable.comments;
    prose.strings += readable.strings;
    labels += (guided.text.match(/@omega\/[a-z0-9-]+/g) ?? []).length;
    changed += result.changed.length;
    for (const entry of result.changed) specifiers.set(entry.from.split("/").slice(0, 2).join("/"), entry.to.split("/").slice(0, 2).join("/"));
    if (guided.text !== original) await writeFile(full, guided.text);
  }

  const staged = {
    name: published,
    version,
    ...(manifest.description ? { description: rewriteMentions(dist, manifest.description) } : {}),
    license: manifest.license ?? "Apache-2.0",
    type: manifest.type,
    ...(manifest.main ? { main: manifest.main } : {}),
    ...(manifest.types ? { types: manifest.types } : {}),
    ...(manifest.exports ? { exports: ensureDefaultExportConditions(manifest.exports) } : {}),
    ...(manifest.bin ? { bin: manifest.bin } : {}),
    ...(manifest.sideEffects !== undefined ? { sideEffects: manifest.sideEffects } : {}),
    files: [...new Set([...whitelist, "README.md", "LICENSE"])],
    engines: manifest.engines ?? { node: NODE_ENGINES },
    ...(manifest.keywords ? { keywords: manifest.keywords.map((keyword) => rewriteMentions(dist, keyword)) } : {}),
    ...linkFields(dist, workspaceDir, repoRoot),
    dependencies: mapDependencies(dist, manifest.dependencies, version, "dependencies"),
    peerDependencies: mapDependencies(dist, manifest.peerDependencies, version, "peerDependencies"),
    ...(manifest.peerDependenciesMeta ? { peerDependenciesMeta: Object.fromEntries(
      Object.entries(manifest.peerDependenciesMeta).map(([name, metadata]) => [mapSpecifier(dist, name), metadata])
    ) } : {}),
    publishConfig: { registry: stagingRegistry(dist, { publicRegistry }) }
  };
  for (const key of Object.keys(staged)) if (staged[key] === undefined) delete staged[key];
  if (JSON.stringify(staged).includes("workspace:")) throw new Error(`${published}: staged manifest still has a workspace: range`);
  await writeFile(path.join(stageDir, "package.json"), `${JSON.stringify(staged, null, 2)}\n`);
  await writeFile(path.join(stageDir, "README.md"), await packageReadme(dist, { workspaceDir, publicRegistry, fullReadmeUrl: fullReadmeUrl(dist, workspaceDir, repoRoot), installText: stagedReadme(dist, { published, description: staged.description, kind: "library", homepage: staged.homepage, publicRegistry }) }));
  await preparePackageBins({ packageRoot: stageDir, manifest: staged });
  if (await exists(path.join(stageDir, 'dist/app/asset-manifest.json'))) await requireThirdPartyNotices(path.join(stageDir, 'dist/app/THIRD-PARTY-NOTICES'));
  return { workspace: workspaceName, published, stageDir, rewrittenSpecifiers: changed, specifierMap: Object.fromEntries(specifiers), rewrittenProse: prose, labelMentions: labels };
}

/** Stage the CLI from the self-contained bundle (packages/cli/dist-bundle). */
export async function stageCli(dist, { repoRoot, version, outDir, publicRegistry = false }) {
  const workspaceDir = workspaceDirOf(repoRoot, dist.ship.cli);
  const bundleDir = path.join(workspaceDir, "dist-bundle");
  const thin = JSON.parse(await readFile(path.join(bundleDir, "package.json"), "utf8").catch(() => {
    throw new Error(`${bundleDir} is missing; run node packages/cli/scripts/bundle.mjs first`);
  }));
  if (thin.name !== dist.ship.cli) throw new Error(`the bundle is ${thin.name}, expected ${dist.ship.cli}`);
  if (thin.dependencies && Object.keys(thin.dependencies).length > 0) throw new Error("the CLI bundle must have no runtime dependencies");
  // The one optional dependency the CLI may name is Playwright, the browser tools' engine: npm installs it next to
  // the CLI (it downloads no browser), so the browser tools can load it.
  const optionalDependencies = Object.keys(thin.optionalDependencies ?? {});
  const unexpectedOptional = optionalDependencies.filter((name) => !OPTIONAL_PEERS.includes(name));
  if (unexpectedOptional.length > 0) throw new Error(`the CLI bundle may name only ${OPTIONAL_PEERS.join(", ")} as an optional dependency, not ${unexpectedOptional.join(", ")}`);
  const published = dist.names.npm;
  const stageDir = path.join(outDir, "cli");
  await rm(stageDir, { recursive: true, force: true });
  await mkdir(stageDir, { recursive: true });
  await requireThirdPartyNotices(path.join(bundleDir, 'THIRD-PARTY-NOTICES'));
  if (!thin.files.includes('THIRD-PARTY-NOTICES')) throw new Error('the CLI manifest must include THIRD-PARTY-NOTICES');
  if (!thin.files.includes("node_runtime")) throw new Error("the CLI manifest must include node_runtime");
  if (!thin.files.includes("python-bridge")) throw new Error("the CLI manifest must include python-bridge");
  const shipped = thin.files.filter((entry) => entry !== "README.md");
  for (const entry of shipped) await cp(path.join(bundleDir, entry), path.join(stageDir, entry), { recursive: true });
  for (const requiredBridgeFile of [
    "node_runtime/runtime.mjs",
    "node_runtime/registry.mjs",
    "node_runtime/adapters/langgraph-js.js",
    "node_runtime/adapters/vercel-ai.js",
    "node_runtime/adapters/mastra.js",
    "python-bridge/omega_bridge/bootstrap.py",
    "python-bridge/omega_bridge/_orjson_compat.py",
    "python-bridge/omega_bridge/adapters/langgraph.py"
  ]) {
    if (!existsSync(path.join(stageDir, requiredBridgeFile))) {
      throw new Error(`the staged CLI bundle is missing required bridge runtime file: ${requiredBridgeFile}`);
    }
  }
  await cp(path.join(repoRoot, "LICENSE"), path.join(stageDir, "LICENSE"));

  let labels = 0;
  const prose = { comments: 0, strings: 0 };
  for (const file of await walk(stageDir)) {
    if (!isSourceFile(file) || isBrowserAsset(file)) continue;
    const text = await readFile(path.join(stageDir, file), "utf8");
    const omegaImports = moduleSpecifiers(text).filter((entry) => entry.specifier.startsWith("@omega/"));
    if (omegaImports.length > 0) throw new Error(`the CLI bundle still imports ${omegaImports[0].specifier} (${file}); it must inline every Omega package`);
    const readable = rewriteProse(dist, text, file);
    const guided = rewriteGuidance(dist, readable.text, file);
    prose.comments += readable.comments;
    prose.strings += readable.strings;
    labels += (guided.text.match(/@omega\/[a-z0-9-]+/g) ?? []).length;
    if (guided.text !== text) await writeFile(path.join(stageDir, file), guided.text);
  }

  const workspace = JSON.parse(await readFile(path.join(workspaceDir, "package.json"), "utf8"));
  const cliKeywords = workspace.keywords ?? thin.keywords;
  const staged = {
    name: published,
    version,
    ...(thin.description ? { description: rewriteMentions(dist, thin.description) } : {}),
    // npm search ranks by keywords; the workspace manifest carries them (the thin bundle manifest is the fallback).
    ...(Array.isArray(cliKeywords) && cliKeywords.length > 0 ? { keywords: cliKeywords.map((keyword) => rewriteMentions(dist, keyword)) } : {}),
    license: workspace.license ?? "Apache-2.0",
    type: thin.type,
    bin: thin.bin,
    files: [...new Set([...shipped, "README.md", "LICENSE"])],
    // Match the thin bundle's Node major/minor preflight at the installed bin.
    engines: { node: NODE_ENGINES },
    ...linkFields(dist, workspaceDir, repoRoot),
    publishConfig: { registry: stagingRegistry(dist, { publicRegistry }) },
    omegaRelease: releaseIdentityField(dist),
    ...(optionalDependencies.length > 0 ? { optionalDependencies: thin.optionalDependencies } : {}),
    peerDependencies: thin.peerDependencies,
    peerDependenciesMeta: thin.peerDependenciesMeta
  };
  await writeFile(path.join(stageDir, "package.json"), `${JSON.stringify(staged, null, 2)}\n`);
  await writeFile(path.join(stageDir, "README.md"), await packageReadme(dist, { workspaceDir, publicRegistry, fullReadmeUrl: fullReadmeUrl(dist, workspaceDir, repoRoot), installText: stagedReadme(dist, { published, description: staged.description, kind: "cli", homepage: staged.homepage, publicRegistry }) }));
  await preparePackageBins({ packageRoot: stageDir, manifest: staged });
  return { workspace: dist.ship.cli, published, stageDir, rewrittenSpecifiers: 0, specifierMap: {}, rewrittenProse: prose, labelMentions: labels };
}

/** Stage the CLI and every shipped library into `outDir`; refuse if any staged text points at a held name. */
export async function stageAll(dist, { repoRoot, version, outDir, publicRegistry = false }) {
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) throw new Error(`version must be semver x.y.z (got ${version})`);
  await mkdir(outDir, { recursive: true });
  const results = [await stageCli(dist, { repoRoot, version, outDir, publicRegistry })];
  for (const workspaceName of dist.ship.libraries) results.push(await stageLibrary(dist, { repoRoot, workspaceName, version, outDir, publicRegistry }));
  const problems = [];
  for (const result of results) problems.push(...(await lintStagedText(result.stageDir, { workspace: result.workspace, scope: npmScope(dist), distribution: dist })).map((line) => `${result.published}: ${line}`));
  for (const result of results) {
    const loads = await stagedRuntimeLoads(result.stageDir, { artifact: result.workspace === dist.ship.cli ? "cli" : result.workspace });
    result.runtimeLoads = loads.summary;
    problems.push(...loads.problems.map((line) => `${result.published}: ${line}`));
  }
  if (problems.length > 0) throw new Error(`staged files send readers to third-party names:\n  ${problems.join("\n  ")}`);
  return { scope: npmScope(dist), version, publishConfigRegistry: stagingRegistry(dist, { publicRegistry }), packages: results };
}
