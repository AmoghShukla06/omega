import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { REPO_ROOT, loadDistribution as load } from "./coordinates.mjs";
import { HELD_NAME_WARNING, NODE_ENGINES, NODE_TYPE_STRIPPING, filesExclusion, linkFields, lintStagedText, stageCli, stageLibrary, stagedReadme, stagedRuntimeLoads } from "./stage-npm.mjs";

const dist = load();

async function withTemp(run) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-stage-test-"));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function write(file, text) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text);
}

test("published links come only from the config, including the declared public repository", async () => {
  const fields = linkFields(dist, "/repo/packages/core", "/repo");
  assert.deepEqual(fields, {
    homepage: dist.links.homepage,
    bugs: dist.links.issues,
    repository: { type: "git", url: `git+${dist.links.repository}.git`, directory: "packages/core" }
  });
  const withoutRepo = { ...dist, links: { docs: dist.links.docs } };
  assert.deepEqual(linkFields(withoutRepo, "/repo/packages/core", "/repo"), { homepage: dist.links.docs });
  const withRepo = linkFields({ ...dist, links: { ...dist.links, repository: "https://github.com/example/omega", issues: "https://support.futureagi.com/omega" } }, "/repo/packages/core", "/repo");
  assert.deepEqual(withRepo.repository, { type: "git", url: "git+https://github.com/example/omega.git", directory: "packages/core" });
  assert.equal(withRepo.bugs, "https://support.futureagi.com/omega");
});

test("a staged package's run-time loads are checked: a computed one that is not reviewed fails the staging", async () => {
  await withTemp(async (dir) => {
    await write(path.join(dir, "dist", "index.js"), 'const PREWARM = ["@omega/core"]; for (const s of PREWARM) await import(s);\n');
    await write(path.join(dir, "dist", "app", "main.js"), "const m = await import(location.href);\n");
    await write(path.join(dir, "dist", "types.d.ts"), 'export type T = import("x").Y;\n');
    const { problems, summary } = await stagedRuntimeLoads(dir, { artifact: "@omega/test" });
    assert.equal(summary.files, 1, "declaration files and the browser bundle are not Node run-time code");
    assert.equal(problems.length, 1, problems.join("\n"));
    assert.match(problems[0], /dist\/index\.js:1 .*import\(s\) loads a computed name/);
  });
});

test("the staged CLI carries the release identity and one Node requirement in its manifest and README", async () => {
  await withTemp(async (repo) => {
    await write(path.join(repo, "LICENSE"), "Apache-2.0\n");
    const bundle = path.join(repo, "packages", "cli", "dist-bundle");
    await write(path.join(repo, "packages", "cli", "package.json"), JSON.stringify({ name: "@omega/cli", version: "0.0.1", license: "Apache-2.0" }));
    await write(path.join(bundle, "package.json"), JSON.stringify({ name: "@omega/cli", version: "0.0.1", type: "module", description: "CLI.", bin: { omega: "./omega-launch.cjs" }, files: ["omega-launch.cjs", "held-name-guard.cjs", "omega.mjs", "README.md", "THIRD-PARTY-NOTICES", "node_runtime", "python-bridge"], engines: { node: ">=22" }, optionalDependencies: { playwright: "1.65.1" } }));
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
      await write(path.join(bundle, rel), rel.endsWith(".py") ? "# fixture\n" : "export {};\n");
    }
    await write(path.join(bundle, "omega-launch.cjs"), "#!/usr/bin/env node\n// launcher\n");
    await write(path.join(bundle, "THIRD-PARTY-NOTICES"), 'Fixture legal artifact. '.repeat(10));
    await write(path.join(repo, 'packages/cli/README.md'), '# CLI\n\nPackage-specific CLI instructions.\n');
    await write(path.join(bundle, "omega.mjs"), "// entry\n");
    // The guard as it ships: its prose is about the held scope, so staging must leave it byte for byte
    // (a name mapped inside a warning turns the warning upside down).
    const guard = await readFile(path.join(REPO_ROOT, "packages", "cli", "scripts", "held-name-guard.cjs"), "utf8");
    await write(path.join(bundle, "held-name-guard.cjs"), guard);
    const result = await stageCli(dist, { repoRoot: repo, version: "1.2.3", outDir: path.join(repo, "out") });
    const manifest = JSON.parse(await readFile(path.join(result.stageDir, "package.json"), "utf8"));
    assert.equal(manifest.name, dist.names.npm);
    assert.deepEqual(manifest.repository, { type: "git", url: `git+${dist.links.repository}.git`, directory: "packages/cli" });
    assert.deepEqual(manifest.omegaRelease.published, {
      cli: dist.names.npm,
      ...Object.fromEntries(dist.ship.libraries.map((name) => [name.slice("@omega/".length), `${dist.names.npm}-${name.slice("@omega/".length)}`]))
    });
    assert.ok(!JSON.stringify(manifest.omegaRelease).includes("@omega/"), "the identity names no held package");
    assert.deepEqual(manifest.engines, { node: NODE_ENGINES });
    const readme = await readFile(path.join(result.stageDir, "README.md"), "utf8");
    assert.ok(readme.includes(`Requires Node.js ${NODE_ENGINES.replace(">=", "")} or later`), readme);
    assert.ok(readme.includes(`needs ${NODE_TYPE_STRIPPING} or later`), readme);
    assert.equal(await readFile(path.join(result.stageDir, "held-name-guard.cjs"), "utf8"), guard, "staging changed the guard");
    assert.match(readme, /Package-specific CLI instructions/);
    assert.equal(readme.split(HELD_NAME_WARNING).length, 2, "the README carries the one warning about held names");
    assert.deepEqual(await lintStagedText(result.stageDir, { workspace: "@omega/cli", owed: [] }), []);
    // Playwright reaches the published manifest as an optional dependency, so npm installs it next to the CLI.
    assert.deepEqual(manifest.optionalDependencies, { playwright: "1.65.1" });
    assert.equal(manifest.peerDependencies, undefined);
    // Any other optional dependency is refused: the CLI inlines everything else.
    const thinPath = path.join(bundle, "package.json");
    const thin = JSON.parse(await readFile(thinPath, "utf8"));
    await write(thinPath, JSON.stringify({ ...thin, optionalDependencies: { ...thin.optionalDependencies, "left-pad": "1.3.0" } }));
    await assert.rejects(stageCli(dist, { repoRoot: repo, version: "1.2.3", outDir: path.join(repo, "out") }), /may name only playwright as an optional dependency, not left-pad/);
  });
});

test("the generated README installs only the configured names", () => {
  const cli = stagedReadme(dist, { published: "@future-agi/omega", description: "CLI", kind: "cli", homepage: "https://example.test" });
  assert.match(cli, /npm install -g @future-agi\/omega\n/);
  assert.match(cli, /npm config set @future-agi:registry/);
  assert.doesNotMatch(cli, /(npm|pnpm|yarn) (i|install|add)[^\n]*@omega\//);
});

test("a library is staged under its published name with exact versions and no workspace ranges", async () => {
  await withTemp(async (repo) => {
    await write(path.join(repo, "LICENSE"), "Apache-2.0\n");
    const pkg = path.join(repo, "packages", "core");
    await write(
      path.join(pkg, "package.json"),
      JSON.stringify({ name: "@omega/core", version: "0.0.1", private: true, type: "module", description: "Core, over the stores in @omega/memory.", keywords: ["omega", "@omega/core"], license: "Apache-2.0", files: ["dist", "README.md", "LICENSE"], exports: { ".": "./dist/index.js" }, dependencies: { "@omega/memory": "workspace:*", yaml: "^2.0.0" }, devDependencies: { vitest: "1" }, scripts: { build: "tsc" }, publishConfig: { access: "public" } })
    );
    await write(path.join(pkg, "dist", "index.js"), 'export * from "@omega/memory";\n// see @omega/core docs, and @omega/server for the daemon\nexport const M = "Hosted providers come from @omega/sandbox-hosted-provider.";\nexport const scope = "@omega/core";\n');
    await write(path.join(pkg, 'README.md'), '# @omega/core\n\nCore, over the stores in @omega/memory.\n\n## Limitations\n\nCaller-owned configuration.\n');
    await write(path.join(pkg, "dist", "index.js.map"), "{}");
    await write(path.join(pkg, "dist", "index.d.ts"), 'export * from "@omega/memory/stores";\n');
    const result = await stageLibrary(dist, { repoRoot: repo, workspaceName: "@omega/core", version: "1.2.3", outDir: path.join(repo, "out") });
    const manifest = JSON.parse(await readFile(path.join(result.stageDir, "package.json"), "utf8"));
    assert.equal(manifest.name, "@future-agi/omega-core");
    assert.equal(manifest.version, "1.2.3");
    assert.deepEqual(manifest.dependencies, { "@future-agi/omega-memory": "1.2.3", yaml: "^2.0.0" });
    assert.equal(manifest.private, undefined);
    assert.equal(manifest.scripts, undefined);
    assert.equal(manifest.devDependencies, undefined);
    assert.deepEqual(manifest.publishConfig, { registry: dist.channel.placeholderRegistry });
    assert.deepEqual(manifest.repository, { type: "git", url: `git+${dist.links.repository}.git`, directory: "packages/core" });
    assert.equal(manifest.homepage, dist.links.homepage);
    assert.equal(manifest.bugs, dist.links.issues);
    // npm view and the registry page show the description; the README repeats it.
    assert.equal(manifest.description, "Core, over the stores in @future-agi/omega-memory.");
    assert.deepEqual(manifest.keywords, ["omega", "@future-agi/omega-core"]);
    assert.match(await readFile(path.join(result.stageDir, "README.md"), "utf8"), /^Core, over the stores in @future-agi\/omega-memory\.$/m);
    assert.equal(
      await readFile(path.join(result.stageDir, "dist", "index.js"), "utf8"),
      'export * from "@future-agi/omega-memory";\n// see @future-agi/omega-core docs, and omega-internal:server for the daemon\nexport const M = "Hosted providers come from @future-agi/omega-sandbox-hosted-provider.";\nexport const scope = "@omega/core";\n'
    );
    assert.deepEqual(result.rewrittenProse, { comments: 2, strings: 1 });
    assert.equal(result.labelMentions, 1, "the bare label is counted, not changed");
    assert.equal(await readFile(path.join(result.stageDir, "dist", "index.d.ts"), "utf8"), 'export * from "@future-agi/omega-memory/stores";\n');
    await assert.rejects(stat(path.join(result.stageDir, "dist", "index.js.map")), "source maps are not shipped");
    assert.equal(await readFile(path.join(result.stageDir, "LICENSE"), "utf8"), "Apache-2.0\n");
    assert.equal(result.rewrittenSpecifiers, 2);
  });
});

test("a library whose built output is missing is refused, not shipped empty", async () => {
  await withTemp(async (repo) => {
    await write(path.join(repo, "LICENSE"), "x\n");
    await write(path.join(repo, "packages", "memory", "package.json"), JSON.stringify({ name: "@omega/memory", version: "0.0.1", files: ["dist"] }));
    await assert.rejects(stageLibrary(dist, { repoRoot: repo, workspaceName: "@omega/memory", version: "0.0.1", outDir: path.join(repo, "out") }), /does not exist; build it first/);
  });
});

// The MUST Studio bridge uses React only in ./browser; headless installs must not acquire it.
test("library staging preserves optional peer metadata under projected names", async () => {
  await withTemp(async (repo) => {
    const pkg = path.join(repo, "packages", "core");
    await write(path.join(repo, "LICENSE"), "Apache-2.0\n");
    await write(path.join(pkg, "package.json"), JSON.stringify({
      name: "@omega/core", type: "module", files: ["dist"],
      peerDependencies: { react: "18.3.1", "@omega/memory": "workspace:*" },
      peerDependenciesMeta: { react: { optional: true }, "@omega/memory": { optional: true } }
    }));
    await write(path.join(pkg, "dist/index.js"), "export {};\n");
    await write(path.join(pkg, "README.md"), "# Fixture\n");
    const result = await stageLibrary(dist, { repoRoot: repo, workspaceName: "@omega/core", version: "1.2.3", outDir: path.join(repo, "out") });
    const manifest = JSON.parse(await readFile(path.join(result.stageDir, "package.json"), "utf8"));
    assert.deepEqual(manifest.peerDependenciesMeta, { react: { optional: true }, "@future-agi/omega-memory": { optional: true } });
    assert.deepEqual(manifest.peerDependencies, { react: "18.3.1", "@future-agi/omega-memory": "1.2.3" });
  });
});

test("a `!` entry in a library's files list keeps the paths it names out of the staged package, as npm pack does", async () => {
  await withTemp(async (repo) => {
    const pkg = path.join(repo, "packages", "core");
    await write(path.join(repo, "LICENSE"), "Apache-2.0\n");
    await write(path.join(pkg, "package.json"), JSON.stringify({ name: "@omega/core", type: "module", files: ["dist", "!dist/dev-only.*", "!dist/scratch/"] }));
    await write(path.join(pkg, "README.md"), "# Fixture\n");
    for (const file of ["dist/index.js", "dist/index.d.ts", "dist/dev-only.js", "dist/dev-only.d.ts", "dist/dev-only-not.js", "dist/scratch/a.js", "dist/nested/dev-only.js"]) await write(path.join(pkg, file), "export {};\n");
    const result = await stageLibrary(dist, { repoRoot: repo, workspaceName: "@omega/core", version: "1.2.3", outDir: path.join(repo, "out") });
    const shipped = (await readdir(path.join(result.stageDir, "dist"), { recursive: true })).map((file) => file.split(path.sep).join("/")).sort();
    assert.deepEqual(shipped, ["dev-only-not.js", "index.d.ts", "index.js", "nested", "nested/dev-only.js"]);
    for (const [entry, file, excluded] of [
      ["!dist/dev-only.*", "dist/dev-only.d.ts", true],
      ["!dist/dev-only.*", "dist/nested/dev-only.js", false],
      ["!*.snap", "dist/a/b/x.snap", true],
      ["!/dist/x.js", "dist/x.js", true],
      ["!./dist/x.js", "dist/x.js", true],
      ["!/x.js", "dist/x.js", false],
      ["!dist/**/x.js", "dist/a/b/x.js", true]
    ]) assert.equal(filesExclusion(entry)(file), excluded, `${entry} on ${file}`);
    const manifest = JSON.parse(await readFile(path.join(result.stageDir, "package.json"), "utf8"));
    assert.deepEqual(manifest.files, ["dist", "README.md", "LICENSE"], "the staged tree has the exclusions applied, so its manifest lists only what it ships");
  });
});

// The memory DEV loop (packages/bench/src/memory-dev-loop.ts) loads caller-supplied adapter modules by
// path, a computed load runtime-imports.mjs refuses in a shipped library. It runs from the repo checkout,
// so the published @omega/bench leaves it out. This stages the built workspace package as stageAll does.
test("the staged @omega/bench leaves out the memory DEV loop, and its run-time loads report no problems", async () => {
  const bench = path.join(REPO_ROOT, "packages", "bench");
  if (!existsSync(path.join(bench, "dist", "index.js"))) {
    execFileSync("pnpm", ["--filter", "@omega/bench...", "-r", "--sort", "build"], { cwd: REPO_ROOT, stdio: "inherit" });
  }
  await withTemp(async (outDir) => {
    const result = await stageLibrary(dist, { repoRoot: REPO_ROOT, workspaceName: "@omega/bench", version: "0.0.1", outDir });
    const { problems } = await stagedRuntimeLoads(result.stageDir, { artifact: "@omega/bench" });
    assert.deepEqual(problems, [], problems.join("\n"));
    const shipped = (await readdir(result.stageDir, { recursive: true, withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .map((entry) => path.relative(result.stageDir, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"));
    assert.ok(shipped.includes("dist/index.js"), "the staged package keeps its built entry");
    assert.deepEqual(shipped.filter((file) => /memory-dev-loop/.test(file)), []);
  });
});

test("stageCli copies thin.optionalDependencies (playwright) into the staged package.json and omits it when absent", async () => {
  await withTemp(async (repo) => {
    await write(path.join(repo, "LICENSE"), "Apache-2.0\n");
    const bundle = path.join(repo, "packages", "cli", "dist-bundle");
    await write(path.join(repo, "packages", "cli", "package.json"), JSON.stringify({ name: "@omega/cli", version: "0.0.1", license: "Apache-2.0" }));
    await write(path.join(repo, "packages", "cli", "README.md"), "# CLI\n\nPackage-specific CLI instructions.\n");
    await write(
      path.join(bundle, "package.json"),
      JSON.stringify({
        name: "@omega/cli",
        version: "0.0.1",
        type: "module",
        description: "CLI.",
        bin: { omega: "./omega-launch.cjs" },
        files: ["omega-launch.cjs", "omega.mjs", "README.md", "THIRD-PARTY-NOTICES", "node_runtime", "python-bridge"],
        engines: { node: ">=22" },
        optionalDependencies: { playwright: "1.60.0" }
      })
    );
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
      await write(path.join(bundle, rel), "// bridge fixture\n");
    }
    await write(path.join(bundle, "omega-launch.cjs"), "#!/usr/bin/env node\n// launcher\n");
    await write(path.join(bundle, "THIRD-PARTY-NOTICES"), "Fixture legal artifact. ".repeat(10));
    await write(path.join(bundle, "omega.mjs"), "// entry\n");
    const result = await stageCli(dist, { repoRoot: repo, version: "1.2.3", outDir: path.join(repo, "out") });
    const manifest = JSON.parse(await readFile(path.join(result.stageDir, "package.json"), "utf8"));
    assert.deepEqual(manifest.optionalDependencies, { playwright: "1.60.0" });
    assert.equal(manifest.optionalDependencies?.playwright, "1.60.0");

    // Verify omitting optionalDependencies on the thin manifest omits the field on staged output as well.
    await write(
      path.join(bundle, "package.json"),
      JSON.stringify({
        name: "@omega/cli",
        version: "0.0.1",
        type: "module",
        description: "CLI.",
        bin: { omega: "./omega-launch.cjs" },
        files: ["omega-launch.cjs", "omega.mjs", "README.md", "THIRD-PARTY-NOTICES", "node_runtime", "python-bridge"],
        engines: { node: ">=22" }
      })
    );
    const stripped = await stageCli(dist, { repoRoot: repo, version: "1.2.3", outDir: path.join(repo, "out-stripped") });
    const strippedManifest = JSON.parse(await readFile(path.join(stripped.stageDir, "package.json"), "utf8"));
    assert.equal(strippedManifest.optionalDependencies, undefined);
  });
});

test("the engines.node every staged package declares is the support matrix floor", async () => {
  const matrix = JSON.parse(await readFile(path.join(REPO_ROOT, "release", "support-matrix.json"), "utf8"));
  assert.equal(NODE_ENGINES, `>=${matrix.node.floor}`);
});

test("staged packages expose a default export condition alongside import and load via tsx and node --import tsx in a default CommonJS npm project", async () => {
  const { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } = await import("node:fs");
  const { spawnSync } = await import("node:child_process");
  const { tmpdir } = await import("node:os");
  const { REPO_ROOT, loadDistribution } = await import("./coordinates.mjs");
  const { ensureDefaultExportConditions } = await import("./stage-npm.mjs");
  const dist = loadDistribution();

  assert.deepEqual(
    ensureDefaultExportConditions({
      ".": { types: "./dist/index.d.ts", import: "./dist/index.js" },
      "./sub": { types: "./dist/sub.d.ts", import: "./dist/sub.js", default: "./dist/custom.js" }
    }),
    {
      ".": { types: "./dist/index.d.ts", import: "./dist/index.js", default: "./dist/index.js" },
      "./sub": { types: "./dist/sub.d.ts", import: "./dist/sub.js", default: "./dist/custom.js" }
    }
  );

  // The source manifests keep exactly one JS condition (packages/core/src/publish-metadata.test.ts);
  // staging adds `default` beside `import` for every shipped library.
  // Live check: stage core, memory, and langchain-adapter into a clean npm init -y project (no "type": "module").
  const root = mkdtempSync(path.join(tmpdir(), "omega-stage-tsx-cjs-"));
  try {
    const stageRoot = path.join(root, "staged");
    await stageLibrary(dist, { repoRoot: REPO_ROOT, workspaceName: "@omega/memory", version: "1.0.1", outDir: stageRoot, publicRegistry: true });
    await stageLibrary(dist, { repoRoot: REPO_ROOT, workspaceName: "@omega/core", version: "1.0.1", outDir: stageRoot, publicRegistry: true });
    await stageLibrary(dist, { repoRoot: REPO_ROOT, workspaceName: "@omega/langchain-adapter", version: "1.0.1", outDir: stageRoot, publicRegistry: true });
    for (const dir of ["memory", "core", "langchain-adapter"]) {
      const staged = JSON.parse(await readFile(path.join(stageRoot, dir, "package.json"), "utf8"));
      for (const [subpath, cond] of Object.entries(staged.exports ?? {})) {
        if (cond && typeof cond === "object" && typeof cond.import === "string") {
          assert.equal(cond.default, cond.import, `staged ${dir} exports[${subpath}] must include default alongside import`);
        }
      }
    }

    const proj = path.join(root, "proj");
    mkdirSync(path.join(proj, "node_modules", "@future-agi"), { recursive: true });
    writeFileSync(path.join(proj, "package.json"), JSON.stringify({ name: "cjs-consumer", version: "1.0.0" }, null, 2));
    cpSync(path.join(stageRoot, "memory"), path.join(proj, "node_modules", "@future-agi", "omega-memory"), { recursive: true });
    cpSync(path.join(stageRoot, "core"), path.join(proj, "node_modules", "@future-agi", "omega-core"), { recursive: true });
    cpSync(path.join(stageRoot, "langchain-adapter"), path.join(proj, "node_modules", "@future-agi", "omega-langchain-adapter"), { recursive: true });
    symlinkSync(path.join(REPO_ROOT, "node_modules", "zod"), path.join(proj, "node_modules", "zod"));
    symlinkSync(path.join(REPO_ROOT, "node_modules", "tsx"), path.join(proj, "node_modules", "tsx"));

    writeFileSync(path.join(proj, "smoke.ts"), [
      'import { InMemoryMemoryStore, agent, defineCrew } from "@future-agi/omega-core";',
      'import { toLangGraphStore } from "@future-agi/omega-langchain-adapter";',
      'async function run() {',
      '  const store = toLangGraphStore(new InMemoryMemoryStore());',
      '  await store.put(["memories", "user-1"], "diet", { text: "vegetarian" });',
      '  const hits = await store.search(["memories", "user-1"], { query: "vegetarian", limit: 1 });',
      '  console.log("CJS_TSX_OK", typeof agent, typeof defineCrew, hits[0]?.key);',
      '}',
      'run().catch((err) => { console.error(err); process.exit(1); });'
    ].join("\n") + "\n");

    const tsxBin = path.join(REPO_ROOT, "node_modules", ".bin", "tsx");
    const r1 = spawnSync(tsxBin, ["smoke.ts"], { cwd: proj, encoding: "utf8" });
    assert.equal(r1.status, 0, `tsx smoke.ts failed: ${r1.stderr}`);
    assert.match(r1.stdout, /CJS_TSX_OK function function diet/);

    const r2 = spawnSync(process.execPath, ["--import", "tsx", "smoke.ts"], { cwd: proj, encoding: "utf8" });
    assert.equal(r2.status, 0, `node --import tsx smoke.ts failed: ${r2.stderr}`);
    assert.match(r2.stdout, /CJS_TSX_OK function function diet/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("every shipped workspace package declares rich npm searchability metadata and a README", async () => {
  const allShipped = [dist.ship.cli, ...dist.ship.libraries];
  assert.equal(allShipped.length, 32);
  for (const ws of allShipped) {
    const dir = path.join(REPO_ROOT, "packages", ws.slice("@omega/".length));
    const pkg = JSON.parse(await readFile(path.join(dir, "package.json"), "utf8"));
    assert.ok(typeof pkg.description === "string" && pkg.description.trim().length >= 15, `${ws}: description too short`);
    assert.ok(Array.isArray(pkg.keywords) && pkg.keywords.length >= 5, `${ws}: must declare >=5 keywords`);
    for (const required of ["omega", "future-agi", "ai-agents", "agent-framework"]) {
      assert.ok(pkg.keywords.includes(required), `${ws}: missing keyword ${required}`);
    }
    assert.ok(existsSync(path.join(dir, "README.md")), `${ws}: missing README.md`);
  }
});

test("stageCli preserves workspace keywords and stageLibrary adds default fallback for Node 22 CJS require(esm)", async () => {
  await withTemp(async (repo) => {
    await write(path.join(repo, "LICENSE"), "Apache-2.0\n");
    const bundle = path.join(repo, "packages", "cli", "dist-bundle");
    await write(path.join(repo, "packages", "cli", "package.json"), JSON.stringify({ name: "@omega/cli", version: "1.0.1", license: "Apache-2.0", keywords: ["omega", "future-agi", "cli"] }));
    await write(path.join(bundle, "package.json"), JSON.stringify({ name: "@omega/cli", version: "1.0.1", type: "module", description: "Omega CLI.", bin: { omega: "./omega-launch.cjs" }, files: ["omega-launch.cjs", "omega.mjs", "README.md", "THIRD-PARTY-NOTICES", "node_runtime", "python-bridge"], engines: { node: ">=22.18.0" } }));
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
      await write(path.join(bundle, rel), "// bridge fixture\n");
    }
    await write(path.join(bundle, "omega-launch.cjs"), "#!/usr/bin/env node\n// launcher\n");
    await write(path.join(bundle, "THIRD-PARTY-NOTICES"), "Fixture legal artifact. ".repeat(10));
    await write(path.join(repo, "packages/cli/README.md"), "# CLI\n\nCLI docs.\n");
    await write(path.join(bundle, "omega.mjs"), "// entry\n");
    const cliResult = await stageCli(dist, { repoRoot: repo, version: "1.0.2", outDir: path.join(repo, "out"), publicRegistry: true });
    const cliManifest = JSON.parse(await readFile(path.join(cliResult.stageDir, "package.json"), "utf8"));
    assert.deepEqual(cliManifest.keywords, ["omega", "future-agi", "cli"]);
    assert.equal(cliManifest.bugs, dist.links.issues);

    const lib = path.join(repo, "packages", "memory");
    await write(path.join(lib, "package.json"), JSON.stringify({
      name: "@omega/memory", version: "1.0.1", private: true, type: "module", license: "Apache-2.0",
      description: "Memory package.", keywords: ["omega", "future-agi", "memory"],
      files: ["dist", "README.md", "LICENSE"],
      exports: { ".": { types: "./dist/index.d.ts", import: "./dist/index.js" } }
    }));
    await write(path.join(lib, "dist/index.js"), "export const ok = true;\n");
    await write(path.join(lib, "dist/index.d.ts"), "export declare const ok: boolean;\n");
    await write(path.join(lib, "README.md"), "# Memory\n");
    const libResult = await stageLibrary(dist, { repoRoot: repo, workspaceName: "@omega/memory", version: "1.0.2", outDir: path.join(repo, "out"), publicRegistry: true });
    const libManifest = JSON.parse(await readFile(path.join(libResult.stageDir, "package.json"), "utf8"));
    assert.deepEqual(libManifest.exports["."], { types: "./dist/index.d.ts", import: "./dist/index.js", default: "./dist/index.js" });
  });
});
