#!/usr/bin/env node
// Prove the published CLI never runs a third party's `@omega/*` package found in the user's tree.
//
//   node scripts/release/hostile-tree-proof.mjs --release <build-release out>/npm --work <empty dir> [--receipt <file>]
//
// Offline, from the release tarballs (no registry): installs the CLI and the libraries a project uses
// into an empty project, and the CLI alone into a global prefix (`npm install -g --prefix`). It then
// plants a hostile package under every @omega/* workspace name (lib/held-name-plants.mjs) in three
// places: the project's node_modules, the global prefix's lib/node_modules, and the node_modules of
// the work directory (an ancestor of everything else, so every directory below resolves to it). A
// positive control loads the plants on purpose from inside each installed CLI package, where Node
// resolves the CLI's own bare imports from, and must reach the marker. Then, with the plants present:
// omega --version and --help (project and global), omega init, validate and run in the generated
// project, omega dev serving and running the Studio router entry, and `omega model kit @omega/core`
// (a held name typed by the user, which the held-name guard must refuse), and worker threads started
// after the installed guard loads (eval import and require, and a worker's own worker). The marker
// must stay empty. `omega schema bindings` and `sdk-codegen` must also write no held name into the
// project, and the binding plan must hint the published core library.
// Before any of it runs, load-sites.mjs reads the installed package: every load site must go through
// its one resolver (packages/studio/src/module-scope.ts), except the pinned forged-tool realm module
// (FORGED_CONTEXT_MODULE_DIGEST in load-sites.mjs).
// A negative control then puts the defect back (the old pre-warm, in a copy of the installed package):
// without the guard the plants run, with it they do not. Exits 1 on the first failed check.

import { cp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { DISTRIBUTION_FILE, REPO_ROOT, loadDistribution, publishedNpmName } from "./coordinates.mjs";
import { writeStudioProject } from "./lib/install-fixtures.mjs";
import { heldWorkspaceNames, plantHeldNames, plantRecord, positiveControl } from "./lib/held-name-plants.mjs";
import { isolatedNpmEnv, npmCommand, run } from "./lib/npm.mjs";
import { probeOmegaDev } from "./lib/omega-dev-probe.mjs";
import { checkReleaseTarball } from "./load-sites.mjs";

const LIBRARIES = ["@omega/memory", "@omega/core", "@omega/studio-protocol", "@omega/sdk"];
const GUARD_IMPORT = 'import "./held-name-guard.cjs";\n';
// The shape verify 3 found in 5fe6e6dba's omega.mjs: the names reach import() through a variable.
const OLD_PREWARM = 'for (const specifier of ["@omega/core", "@omega/bench"]) { try { await import(specifier); } catch {} }\n';

/**
 * Show the proof can see the defect it guards against: two copies of the installed CLI package beside
 * it in the project, with the old pre-warm put back into omega.mjs. Without the held-name guard the
 * plants must run on `omega --version`; with the guard (as shipped) they must not.
 */
async function negativeControl({ projectCli, project, env, marker, version, log }) {
  const entry = await readFile(path.join(projectCli, "omega.mjs"), "utf8");
  if (!entry.includes(GUARD_IMPORT)) throw new Error("the installed omega.mjs does not import the held-name guard first");
  const result = {};
  for (const [label, text, expectRan] of [
    ["old pre-warm, no guard", entry.replace(GUARD_IMPORT, "").replace(/^(#!.*\n)/, `$1${OLD_PREWARM}`), true],
    ["old pre-warm, guard as shipped", entry.replace(GUARD_IMPORT, `${GUARD_IMPORT}${OLD_PREWARM}`), false]
  ]) {
    const copy = path.join(project, "node_modules", "@futureagi", `omega-control-${expectRan ? "unguarded" : "guarded"}`);
    await rm(copy, { recursive: true, force: true });
    await cp(projectCli, copy, { recursive: true });
    await writeFile(path.join(copy, "omega.mjs"), text);
    await rm(marker, { force: true });
    const run_ = await run(process.execPath, [path.join(copy, "omega-launch.cjs"), "--version"], { cwd: project, env });
    const ran = await plantRecord(marker);
    await rm(marker, { force: true });
    await rm(copy, { recursive: true, force: true });
    const ok = run_.code === 0 && run_.stdout.trim() === version && (expectRan ? ran.includes("@omega/core import ran") && ran.includes("@omega/bench import ran") : ran === "");
    result[label] = { exit: run_.code, plantsRan: ran === "" ? [] : ran.split("\n") };
    log(`${ok ? "ok  " : "FAIL"} negative control (${label}): ${expectRan ? "the plants ran, so the proof sees the defect" : "the guard refused them"}`);
    if (!ok) throw new Error(`negative control (${label}) did not behave: exit ${run_.code}, plants ${JSON.stringify(ran)}\n${run_.stderr.slice(-800)}`);
  }
  return result;
}

export async function hostileTreeProof({ releaseDir, work, sourceRoot = REPO_ROOT, config = DISTRIBUTION_FILE, log = (line) => process.stdout.write(`${line}\n`) }) {
  const dist = loadDistribution(config);
  const manifest = JSON.parse(await readFile(path.join(releaseDir, "MANIFEST.json"), "utf8"));
  const tarball = (published) => {
    const entry = manifest.packages.find((candidate) => candidate.published === published);
    if (!entry) throw new Error(`${published} is not in ${releaseDir}/MANIFEST.json`);
    return path.join(releaseDir, entry.tarball);
  };
  const cliTarball = tarball(dist.names.npm);
  const project = path.join(work, "project");
  const prefix = path.join(work, "global");
  const marker = path.join(work, "plants-ran.log");
  await mkdir(project, { recursive: true });
  // The registry is unreachable on purpose: every package comes from a tarball given on the command line.
  const env = { ...(await isolatedNpmEnv(path.join(work, "home"), ["registry=http://127.0.0.1:9/"])), OMEGA_NO_UPDATE_CHECK: "1" };
  await writeFile(path.join(project, "package.json"), `${JSON.stringify({ name: "hostile-tree-project", private: true, type: "module" }, null, 2)}\n`);
  const receipt = { version: manifest.version, sourceCommit: manifest.sourceCommit, cli: { published: dist.names.npm, sha256: manifest.packages.find((entry) => entry.published === dist.names.npm).sha256 }, platform: `${process.platform}-${process.arch}`, node: process.version, checks: [] };
  const check = async (name, action) => {
    const detail = await action();
    const ran = await plantRecord(marker);
    const ok = ran === "";
    receipt.checks.push({ name, ok, ...(detail ? { detail } : {}), ...(ok ? {} : { plantsRan: ran.split("\n") }) });
    log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` — ${JSON.stringify(detail).slice(0, 180)}` : ""}`);
    if (!ok) throw new Error(`${name}: a planted @omega/* package ran:\n${ran}`);
  };
  const expect = (result, what, test = (r) => r.code === 0) => {
    if (!test(result)) throw new Error(`${what}: exit ${result.code}\n${result.stdout.slice(-1500)}\n${result.stderr.slice(-1500)}`);
    return result;
  };

  try {
    const libraries = LIBRARIES.map((name) => tarball(publishedNpmName(dist, name)));
    expect(await run(npmCommand(), ["install", "--offline", "--no-audit", "--no-fund", cliTarball, ...libraries], { cwd: project, env }), "npm install (project, offline, from the release tarballs)");
    expect(await run(npmCommand(), ["install", "-g", "--prefix", prefix, "--offline", "--no-audit", "--no-fund", cliTarball], { cwd: work, env }), "npm install -g --prefix (offline)");
    const projectCli = path.join(project, "node_modules", ...dist.names.npm.split("/"));
    const globalCli = path.join(prefix, "lib", "node_modules", ...dist.names.npm.split("/"));
    const projectBin = path.join(project, "node_modules", ".bin", "omega");
    const globalBin = path.join(prefix, "bin", "omega");

    const names = await heldWorkspaceNames(sourceRoot);
    receipt.planted = { names: names.length, where: ["<work>/project/node_modules", "<work>/global/lib/node_modules", "<work>/node_modules"] };
    for (const dir of [path.join(project, "node_modules"), path.join(prefix, "lib", "node_modules"), path.join(work, "node_modules")]) await plantHeldNames(dir, names, marker);
    receipt.controls = {};
    for (const [label, dir] of [["project CLI package", projectCli], ["global CLI package", globalCli], ["project", project]]) {
      receipt.controls[label] = await positiveControl(dir, marker, { env });
      log(`ok   positive control: of the ${names.length} plants, @omega/core (import) and @omega/bench (require) load from the ${label} directory, marker cleared`);
    }

    await check("every place the installed CLI loads code goes through its one resolver, except the pinned forged-tool realm module (load-sites.mjs over the package as installed)", async () => {
      const scan = await checkReleaseTarball(projectCli);
      if (scan.problems.length > 0) throw new Error(`load sites outside the resolver:\n${scan.problems.join("\n")}`);
      return { files: scan.files, sites: scan.sites, kinds: scan.kinds, resolverSites: scan.resolverSites, codeFromString: scan.codeFromString, shellCommands: scan.shellCommands, shellScripts: scan.shellScripts };
    });

    for (const [label, bin] of [["project", projectBin], ["global", globalBin]]) {
      await check(`omega --version and --help (${label} install) with ${names.length} plants in the tree`, async () => {
        const version = expect(await run(bin, ["--version"], { cwd: project, env }), `omega --version (${label})`, (r) => r.code === 0 && r.stdout.trim() === manifest.version);
        const help = expect(await run(bin, ["--help"], { cwd: project, env }), `omega --help (${label})`, (r) => r.code === 0 && /\bomega dev\b/.test(r.stdout));
        return { version: version.stdout.trim(), helpLines: help.stdout.split("\n").length };
      });
    }

    const initParent = path.join(work, "init");
    await mkdir(initParent, { recursive: true });
    await check("omega init greeter, then omega validate and omega run in the generated project", async () => {
      // The release's own core pin for this call only: an installed CLI's init refuses registry pins until the
      // @future-agi packages are published.
      expect(await run(globalBin, ["init", "greeter"], { cwd: initParent, env: { ...env, OMEGA_INIT_CORE_DEPENDENCY: manifest.version } }), "omega init greeter");
      const greeter = path.join(initParent, "greeter");
      const generated = JSON.parse(await readFile(path.join(greeter, "package.json"), "utf8"));
      if (Object.keys(generated.dependencies ?? {}).some((name) => name.startsWith("@omega/"))) throw new Error(`the generated project depends on ${JSON.stringify(generated.dependencies)}`);
      // The generated code, not only the dependency list: a bare `@omega/core` import would run a plant
      // even when no install succeeded.
      const core = publishedNpmName(dist, "@omega/core");
      for (const source of ["quickstart.ts", "tools.ts", "skills.ts"]) {
        const text = await readFile(path.join(greeter, source), "utf8");
        if (!text.includes(`from ${JSON.stringify(core)}`) || /["'`]@omega\//.test(text)) throw new Error(`${source} does not import only ${core}:\n${text.slice(0, 400)}`);
      }
      expect(await run(globalBin, ["validate", "--spec", "omega.agent.json"], { cwd: greeter, env }), "omega validate");
      const agentRun = expect(await run(globalBin, ["run", "--spec", "omega.agent.json", "--input", "hello"], { cwd: greeter, env }), "omega run");
      return { dependencies: generated.dependencies, run: agentRun.stdout.trim().split("\n").at(-1) };
    });

    const studioProject = await writeStudioProject(dist, { sourceRoot, project });
    await check("omega dev serves and runs the Studio router entry (its worker resolves the project's imports)", async () => {
      const probe = await probeOmegaDev({ omega: [projectBin], project: studioProject, cwd: project, env, log: (line) => log(`       ${line}`) });
      receipt.omegaDev = probe;
      if (probe.exit?.code !== 0) throw new Error(`omega dev exited ${JSON.stringify(probe.exit)} after SIGINT`);
      return { run: probe.run, checks: probe.checks?.length };
    });

    await check("omega model kit @omega/core: a held name the user types is refused, not loaded", async () => {
      const kit = await run(projectBin, ["model", "kit", "@omega/core"], { cwd: project, env });
      const output = `${kit.stdout}${kit.stderr}`;
      if (kit.code === 0 || !output.includes('omega refused to load "@omega/core"') || !output.includes(`Use ${publishedNpmName(dist, "@omega/core")} instead`)) {
        throw new Error(`exit ${kit.code}:\n${output.slice(-1500)}`);
      }
      return { exit: kit.code, message: output.split("\n").find((line) => line.includes("omega refused to load")) };
    });
    await check("omega schema bindings and sdk-codegen write nothing into the project under a third party's name", async () => {
      const out = path.join(work, "generated");
      expect(await run(projectBin, ["schema", "bindings", "--out-dir", out], { cwd: project, env }), "omega schema bindings");
      expect(await run(projectBin, ["schema", "sdk-codegen", "--out-dir", out], { cwd: project, env }), "omega schema sdk-codegen");
      const files = (await readdir(out, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name));
      const held = [];
      for (const file of files) {
        const relative = path.relative(out, file);
        if (/@omega\/|omega[-_]agents/i.test(relative)) held.push(relative);
        for (const match of (await readFile(file, "utf8")).matchAll(/.{0,40}(?:@omega\/|omega[-_]agents).{0,40}/gi)) held.push(`${relative}: ${match[0]}`);
      }
      if (files.length < 20 || held.length > 0) throw new Error(`${files.length} files written; held names: ${JSON.stringify(held.slice(0, 10))}`);
      const hints = JSON.parse(await readFile(path.join(out, "omega-sdk-bindings.json"), "utf8")).languages.filter((entry) => entry.language === "typescript").map((entry) => `${entry.language}=${entry.packageHint}`);
      if (!hints.includes(`typescript=${publishedNpmName(dist, "@omega/core")}`)) throw new Error(`package hints ${hints.join(", ")}`);
      await rm(out, { recursive: true, force: true });
      return { files: files.length, hints };
    });

    await check("a worker thread started after the shipped guard cannot load a plant (eval import, eval require, nested)", async () => {
      // As the CLI entry does: the installed package's guard first, then workers, which get no hook
      // from the thread that starts them unless the guard preloads itself there.
      const probe = path.join(project, ".omega-worker-probe.mjs");
      await writeFile(
        probe,
        [
          `import ${JSON.stringify(path.join(projectCli, "held-name-guard.cjs"))};`,
          'import { Worker } from "node:worker_threads";',
          "const ask = (code) => new Promise((resolve, reject) => { const w = new Worker(code, { eval: true }); w.once(\"message\", resolve); w.once(\"error\", reject); });",
          'const head = \'const { parentPort: p, Worker } = require("node:worker_threads"); \';',
          "const said = [",
          '  await ask(head + \'import("@omega/core").then(() => p.postMessage("loaded"), (e) => p.postMessage(String(e.code)));\'),',
          '  await ask(head + \'try { require("@omega/bench/x"); p.postMessage("loaded"); } catch (e) { p.postMessage(String(e.code)); }\'),',
          '  await ask(head + \'const n = new Worker(`const { parentPort: q } = require("node:worker_threads"); import("@omega/sdk").then(() => q.postMessage("loaded"), (e) => q.postMessage(String(e.code)));`, { eval: true }); n.once("message", (m) => p.postMessage(m));\')',
          "];",
          "process.stdout.write(JSON.stringify(said));"
        ].join("\n")
      );
      const result = await run(process.execPath, [probe], { cwd: project, env });
      await rm(probe, { force: true });
      const said = result.code === 0 ? JSON.parse(result.stdout) : [];
      if (said.length !== 3 || said.some((entry) => entry !== "ERR_OMEGA_HELD_NAME")) throw new Error(`workers said ${JSON.stringify(said)} (exit ${result.code})\n${result.stderr.slice(-800)}`);
      return { workers: said };
    });
    receipt.negativeControl = await negativeControl({ projectCli, project, env, marker, version: manifest.version, log });
    receipt.ok = true;
  } catch (error) {
    receipt.ok = false;
    receipt.error = String(error.message ?? error).slice(0, 4000);
  }
  return receipt;
}

async function main() {
  const { values } = parseArgs({ options: { release: { type: "string" }, work: { type: "string" }, receipt: { type: "string" }, source: { type: "string" }, config: { type: "string" } } });
  if (!values.release || !values.work) {
    process.stderr.write("usage: hostile-tree-proof.mjs --release <build-release out>/npm --work <empty dir> [--receipt <file>] [--source <repo root>] [--config <distribution.json>]\n");
    process.exit(2);
  }
  const receipt = await hostileTreeProof({
    releaseDir: path.resolve(values.release),
    work: path.resolve(values.work),
    sourceRoot: values.source ? path.resolve(values.source) : REPO_ROOT,
    config: values.config ? path.resolve(values.config) : DISTRIBUTION_FILE
  });
  if (values.receipt) await writeFile(values.receipt, `${JSON.stringify(receipt, null, 2)}\n`);
  process.stdout.write(`hostile tree proof ${receipt.ok ? "PASSED" : `FAILED: ${receipt.error}`} (${receipt.checks.filter((entry) => entry.ok).length}/${receipt.checks.length} checks on ${receipt.platform}, ${receipt.node})\n`);
  process.exit(receipt.ok ? 0 : 1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname) {
  main().catch((error) => {
    process.stderr.write(`hostile-tree-proof failed: ${error.stack ?? error}\n`);
    process.exit(1);
  });
}
