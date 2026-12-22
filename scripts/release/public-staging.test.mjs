// Exercise the publish build's packaging command, not a separately chosen staging option.
// Build outputs are synthetic; Core and Memory README inputs are real. npm only packs,
// and plan validation never contacts a registry.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { buildSteps } from "../ci/publish/build.mjs";
import { buildPlan, PUBLIC_NPM_REGISTRY, tarManifest } from "../ci/publish/plan.mjs";
import { loadDistribution, npmScope, REPO_ROOT, registryVerdict, shortName } from "./coordinates.mjs";
import { renderPublishedNames } from "./generate-published-names.mjs";
import { HELD_TEXT_OWED } from "./held-text-lint.mjs";
import { STAMP_LINE } from "./installer-stamp.mjs";
import { RESOLVER_MODULE } from "./load-sites.mjs";
import { PACKAGE_README_MAX_BYTES, packageReadme, readmeSections } from "./package-readme.mjs";
import { publishRelease } from "./publish-local.mjs";
import { rewriteMentions } from "./rewrite-specifiers.mjs";
import { REVIEWED_COMPUTED_IMPORTS } from "./runtime-imports.mjs";
import { HELD_NAME_WARNING, NODE_ENGINES, NODE_TYPE_STRIPPING, stagedReadme } from "./stage-npm.mjs";

const dist = loadDistribution();
const version = "1.2.3";
const json = async (file) => JSON.parse(await readFile(file, "utf8"));
const realReadmePackages = ["@omega/core", "@omega/memory"];
const originalReadme = (name) => readFile(path.join(REPO_ROOT, "packages", shortName(name), "README.md"), "utf8");

function checkPublicReadme(text, original, name) {
  const published = `${dist.names.npm}-${shortName(name)}`;
  // The generated install block leads the page; Core keeps its corrected "Install and import" section
  // (subpath documentation), while a plain source-checkout "## Install" section is not published.
  assert.ok(text.startsWith(`# ${published}\n`), `${name}: the page starts with the generated header`);
  assert.equal(text.search(/npm (i|install) /), text.indexOf(`npm install ${published}`), `${name}: the first install command is the public npm one`);
  if (name === "@omega/core") assert.ok(text.includes(`Install \`${published}\` from public npm`), `${name}: the preserved install section must describe public npm`);
  assert.doesNotMatch(text, /is not on npm|not published to npm|"private": true|name on the public npm registry belongs to another project|<your Omega package channel>/);
  assert.doesNotMatch(text, /From the repository root, .* resolves by name/);
  // Everything outside the obsolete install section, including all package-specific limitations,
  // examples and security guidance, must survive exactly as the normal coordinate mapping produces it.
  // The page is cut at a section boundary to the registry size limit; every section it does publish
  // is exactly the mapped source section, and the rest is linked from "## Documentation".
  const reference = rewriteMentions(dist, original);
  const sections = readmeSections(text).slice(1).filter((section) => !/^(Install(?: and import)?|Documentation)$/.test(section.heading));
  assert.ok(sections.length > 0, `${name}: the page keeps the package's own sections`);
  for (const section of sections) assert.ok(reference.includes(section.text.trimEnd()), `${name}: section "${section.heading}" is published as the coordinate mapping produces it`);
  assert.ok(Buffer.byteLength(text) <= PACKAGE_README_MAX_BYTES, `${name}: the page fits the registry limit`);
  assert.match(text, /^## Documentation$/m);
  if (name === "@omega/core") {
    const subpaths = original.split("\n").find((line) => line.startsWith("From the repository root,")).split("Besides ")[1];
    assert.ok(text.includes(`Besides ${rewriteMentions(dist, subpaths)}`), "keep Core's subpath documentation");
    assert.ok(text.includes(rewriteMentions(dist, "Core imports the built `@omega/memory` package, so build the whole workspace rather than core alone.")));
  }
}

async function write(root, file, value) {
  const target = path.join(root, file);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, typeof value === "string" ? value : JSON.stringify(value));
}

// A tiny built workspace containing EVERY configured shipped package, plus a real minimal Studio
// page build so the normal SBOM pass and the normal staging checks still run unmocked.
async function fixture(root) {
  await write(root, "LICENSE", "Apache-2.0\n");
  await write(root, "release/distribution.json", dist);
  await write(root, "scripts/install-remote.sh", `#!/bin/sh\n${STAMP_LINE}\n`);
  for (const name of [dist.ship.cli, ...dist.ship.libraries]) {
    const dir = `packages/${shortName(name)}`;
    await write(root, `${dir}/package.json`, { name, version, type: "module", license: "Apache-2.0", files: ["dist", "README.md"] });
    await write(root, `${dir}/README.md`, realReadmePackages.includes(name) ? await originalReadme(name) : "# Fixture\n\nPackage-specific instructions.\n");
    await write(root, `${dir}/dist/index.js`, "export {};\n");
  }
  // The normal runtime-load check also requires each reviewed site to remain present at its line.
  const reviewedByFile = new Map();
  for (const entry of REVIEWED_COMPUTED_IMPORTS.filter((entry) => dist.ship.libraries.includes(entry.artifact))) {
    const file = entry.file ?? `dist/${entry.module}`;
    const key = `packages/${shortName(entry.artifact)}/${file}`;
    const list = reviewedByFile.get(key) ?? [];
    list.push(entry);
    reviewedByFile.set(key, list);
  }
  for (const [targetFile, entries] of reviewedByFile) {
    const maxLine = Math.max(...entries.map((e) => e.line ?? 1));
    const lines = Array.from({ length: maxLine }, () => "");
    for (const entry of entries) {
      const idx = (entry.line ?? 1) - 1;
      const invoke = entry.call === "resolve" ? `require.resolve(${entry.argument});` : `${entry.call}(${entry.argument});`;
      const calls = Array.from({ length: entry.count }, () => invoke).join(" ");
      lines[idx] = `${lines[idx]}function fixtureLoad_${idx}(moduleUrl, spec, reference, name, url, publishedUrl, specifier, resolved, destination, packageFile, target, file, plan, module, IMPORT_ROOTS) { ${calls} }`;
    }
    await write(root, targetFile, `${lines.join("\n")}\n`);
  }
  const names = renderPublishedNames(dist);
  await write(root, "packages/core/src/published-names.ts", names);
  await write(root, "packages/core/dist/published-names.js", names);
  const bundle = "packages/cli/dist-bundle";
  await write(root, `${bundle}/package.json`, { name: dist.ship.cli, version, type: "module", bin: { omega: "./omega.mjs" }, files: ["omega.mjs", "chunks", "THIRD-PARTY-NOTICES", "node_runtime", "python-bridge"] });
  for (const rel of [
    "node_runtime/runtime.mjs",
    "node_runtime/registry.mjs",
    "node_runtime/adapters/langgraph-js.js",
    "node_runtime/adapters/vercel-ai.js",
    "node_runtime/adapters/mastra.js",
    "python-bridge/omega_bridge/bootstrap.py",
    "python-bridge/omega_bridge/_orjson_compat.py",
    "python-bridge/omega_bridge/adapters/langgraph.py"
  ]) {
    await write(root, `${bundle}/${rel}`, rel.endsWith(".py") ? "# fixture\n" : "export {};\n");
  }
  await write(root, `${bundle}/omega.mjs`, `#!/usr/bin/env node\n// ${RESOLVER_MODULE}\nfunction loadUserModule(u) { return import(u); }\n`);
  const owed = HELD_TEXT_OWED.filter((entry) => entry.package === dist.ship.cli)
    .flatMap((entry) => Array.from({ length: entry.count ?? 1 }, () => `console.log(${JSON.stringify(entry.text)});`));
  await write(root, `${bundle}/chunks/hub-command-fixture.mjs`, `${owed.join("\n")}\n`);
  await write(root, `${bundle}/THIRD-PARTY-NOTICES`, "Fixture legal artifact. ".repeat(10));
  await write(root, `${bundle}/bundle-inputs.json`, { inputs: { "dist/index.js": { bytes: 11 } } });
  const studio = path.join(root, "packages/studio-ui");
  const requireStudio = createRequire(path.join(REPO_ROOT, "packages/studio-ui/package.json"));
  await mkdir(path.join(studio, "node_modules"));
  await symlink(path.dirname(requireStudio.resolve("esbuild/package.json")), path.join(studio, "node_modules/esbuild"), "dir");
  await write(studio, "src/app/main.tsx", 'console.log("fixture");\n');
  await write(studio, "tsconfig.app.json", {});
  await write(
    studio,
    "build/page-styles.mjs",
    "export function unlinkedStyleCopies() { return []; }\n"
  );
  await write(
    studio,
    "build/app-bundle.mjs",
    [
      'import path from "node:path";',
      'export function studioPageEsbuildOptions({ packageRoot, outdir, logLevel = "silent", write = false }) {',
      "  return {",
      '    entryPoints: { main: path.join(packageRoot, "src/app/main.tsx") }, outdir, write,',
      '    entryNames: "[name]-[hash]", chunkNames: "chunk-[hash]", assetNames: "[name]-[hash]",',
      '    bundle: true, splitting: true, format: "esm", platform: "browser", target: ["chrome111", "firefox115", "safari16.4"],',
      '    minify: true, sourcemap: false, jsx: "automatic", loader: { ".woff2": "file" },',
      '    define: { "process.env.NODE_ENV": \'"production"\' }, tsconfig: path.join(packageRoot, "tsconfig.app.json"), absWorkingDir: packageRoot, metafile: true, logLevel',
      "  };",
      "}",
      ""
    ].join("\n")
  );
  const esbuild = requireStudio("esbuild");
  const page = await esbuild.build({
    entryPoints: { main: path.join(studio, "src/app/main.tsx") }, outdir: path.join(studio, "dist/app"),
    write: false, entryNames: "[name]-[hash]", chunkNames: "chunk-[hash]", assetNames: "[name]-[hash]",
    bundle: true, splitting: true, format: "esm", platform: "browser", target: ["chrome111", "firefox115", "safari16.4"],
    minify: true, sourcemap: false, jsx: "automatic", loader: { ".woff2": "file" },
    define: { "process.env.NODE_ENV": '"production"' }, tsconfig: path.join(studio, "tsconfig.app.json"), absWorkingDir: studio
  });
  for (const file of page.outputFiles) await write(studio, `dist/app/${path.basename(file.path)}`, file.text);
  await write(studio, "dist/app/asset-manifest.json", { files: page.outputFiles.map((file) => ({ name: path.basename(file.path) })) });
  await write(studio, "dist/app/THIRD-PARTY-NOTICES", "Fixture legal artifact. ".repeat(10));
  const git = (...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.test", "-c", "commit.gpgsign=false", ...args], {
    cwd: root, encoding: "utf8", env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(root, "no-global"), GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0" }
  }).trim();
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "synthetic packaging fixture");
  return git("rev-parse", "HEAD");
}

async function withRelease(publicBuild, check) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-public-stage-"));
  try {
    const repo = path.join(dir, "repo");
    const sourceSha = await fixture(repo);
    const out = path.join(dir, "release");
    const args = publicBuild
      ? buildSteps({ version, out }).find(([, , args]) => args[0] === "scripts/release/build-release.mjs")[2]
      : ["scripts/release/build-release.mjs", "--out", out, "--version", version];
    // Even a public registry in the environment must not select public staging by default.
    execFileSync(process.execPath, [path.join(REPO_ROOT, args[0]), ...args.slice(1), "--repo", repo], {
      cwd: REPO_ROOT, encoding: "utf8", timeout: 120_000,
      env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0", npm_config_registry: PUBLIC_NPM_REGISTRY }
    });
    const manifest = await json(path.join(out, "npm/MANIFEST.json"));
    await check({ out, manifest, sourceSha });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function checkPackages(out, manifest, registry) {
  assert.deepEqual(manifest.packages.map((entry) => entry.workspace).sort(), [dist.ship.cli, ...dist.ship.libraries].sort());
  for (const entry of manifest.packages) {
    const tarball = path.join(out, "npm", entry.tarball);
    assert.equal(tarManifest(tarball).publishConfig.registry, registry, entry.workspace);
    const readme = execFileSync("tar", ["-xzOf", tarball, "package/README.md"], { encoding: "utf8" });
    assert.ok(readme.includes(`npm install ${entry.kind === "cli" ? "-g " : ""}${entry.published}\n`), entry.workspace);
    if (registry === PUBLIC_NPM_REGISTRY) {
      assert.doesNotMatch(readme, /<your Omega package channel>|npm config set/);
      if (realReadmePackages.includes(entry.workspace)) checkPublicReadme(readme, await originalReadme(entry.workspace), entry.workspace);
    } else {
      assert.ok(readme.includes(`npm config set ${npmScope(dist)}:registry <your Omega package channel>\n`), entry.workspace);
      if (realReadmePackages.includes(entry.workspace)) {
        const footer = stagedReadme(dist, { published: entry.published, kind: "library", homepage: dist.links.homepage });
        assert.equal(readme, `${rewriteMentions(dist, await originalReadme(entry.workspace)).trimEnd()}\n\n## Package channel\n\n${footer.replace(/^# .+\n\n/, "")}`);
      }
    }
  }
}

test("T1: the publish build stages every package for public npm and the real plan accepts its tarballs", async () => {
  await withRelease(true, async ({ out, manifest, sourceSha }) => {
    const result = buildPlan({ releaseDir: out, version, distribution: dist, sourceSha, readTarManifest: tarManifest });
    assert.deepEqual(result.problems, [], "the publish build must not stage loopback-only tarballs");
    await checkPackages(out, manifest, PUBLIC_NPM_REGISTRY);
    assert.equal(manifest.publishConfigRegistry, PUBLIC_NPM_REGISTRY);
    const provenance = await json(path.join(out, "npm", manifest.provenance));
    assert.equal(provenance.predicate.buildDefinition.externalParameters.publishConfigRegistry, PUBLIC_NPM_REGISTRY);
  });
});

test("T2: default staging stays loopback and publish-local still refuses public npm", async () => {
  assert.equal(registryVerdict(dist, PUBLIC_NPM_REGISTRY).allowed, false);
  await assert.rejects(publishRelease({ dir: "/nonexistent", registry: PUBLIC_NPM_REGISTRY, env: {} }), /public registry/);
  await withRelease(false, async ({ out, manifest, sourceSha }) => {
    await checkPackages(out, manifest, dist.channel.placeholderRegistry);
    assert.equal(manifest.publishConfigRegistry, dist.channel.placeholderRegistry);
    const result = buildPlan({ releaseDir: out, version, distribution: dist, sourceSha, readTarManifest: tarManifest });
    assert.equal(result.problems.length, manifest.packages.length);
    assert.ok(result.problems.every((problem) => problem.includes(`was staged for ${dist.channel.placeholderRegistry}; restage it`)));
  });
});

for (const name of realReadmePackages) {
  test(`T4: public mode corrects the real ${name} README without dropping package limitations`, async () => {
    const workspaceDir = path.join(REPO_ROOT, "packages", shortName(name));
    const original = await originalReadme(name);
    const installText = stagedReadme(dist, { published: `${dist.names.npm}-${shortName(name)}`, kind: "library", homepage: dist.links.homepage, publicRegistry: true });
    const text = await packageReadme(dist, { workspaceDir, installText, publicRegistry: true });
    checkPublicReadme(text, original, name);
    assert.equal(await originalReadme(name), original, "the source README must never be edited");
  });

  test(`T5: default and explicitly false modes preserve the entire real ${name} README bytes`, async () => {
    const workspaceDir = path.join(REPO_ROOT, "packages", shortName(name));
    const original = await originalReadme(name);
    const installText = stagedReadme(dist, { published: `${dist.names.npm}-${shortName(name)}`, kind: "library", homepage: dist.links.homepage });
    const expected = `${rewriteMentions(dist, original).trimEnd()}\n\n## Package channel\n\n${installText.replace(/^# .+\n\n/, "")}`;
    assert.equal(await packageReadme(dist, { workspaceDir, installText }), expected);
    assert.equal(await packageReadme(dist, { workspaceDir, installText, publicRegistry: false }), expected);
    assert.equal(await originalReadme(name), original, "the source README must never be edited");
  });
}

test("T3: public README install steps omit the channel placeholder; default README bytes stay unchanged", () => {
  for (const kind of ["cli", "library"]) {
    const published = kind === "cli" ? dist.names.npm : `${dist.names.npm}-core`;
    const options = { published, kind, description: "Fixture.", homepage: dist.links.homepage };
    const expected = [
      `# ${published}`, "", "Fixture.", "", "## Install", "", "```sh",
      `npm config set ${npmScope(dist)}:registry <your Omega package channel>`,
      `npm install ${kind === "cli" ? "-g " : ""}${published}`,
      ...(kind === "cli" ? ["omega --help", "omega dev    # Omega Studio for the project in this directory"] : []),
      "```", "", `Release package coordinates use the \`${npmScope(dist)}\` scope. ${HELD_NAME_WARNING}`, "",
      `Requires Node.js ${NODE_ENGINES.replace(/^>=/, "")} or later; loading TypeScript with plain \`node\`, as \`omega dev\` does for a TypeScript project, needs ${NODE_TYPE_STRIPPING} or later. Documentation: ${dist.links.homepage}`, ""
    ].join("\n");
    assert.equal(stagedReadme(dist, options), expected);
    assert.equal(stagedReadme(dist, { ...options, publicRegistry: true }), expected.replace(`npm config set ${npmScope(dist)}:registry <your Omega package channel>\n`, ""));
  }
});
