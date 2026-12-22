// Drive an installed `omega init` the way a user would, and check that the project it writes lives on
// the published names only.
//
//   1. `omega init greeter` in an empty directory; no warning, and the next commands it prints use npm.
//   2. The project depends on exactly `{ <published core>: <release version> }`, its sources import that
//      name, package.json and the TypeScript sources never mention a third-party-held package
//      (`@omega/*`, `omega-agents`), and no other file it wrote installs, imports or depends on one
//      (the staging lint's rule, stage-npm.mjs heldNameUses). A generator's provenance label, such as
//      core's `"source": "@omega/core/framework"` in omega.framework.json, is counted and reported.
//   3. The documented trio (docs/public-docs/get-started/project-structure.md): `omega validate`,
//      `omega run --input hello`, `omega eval`, printing exactly what the page shows.
//   4. The project's own install and scripts: `npm install` with the user config the install docs give
//      (the Omega scope on the private registry; here `@omega` is pinned there too, so a regression
//      fetches a decoy and is caught instead of a stranger's package), the rest from the public npm
//      registry (tsx, typescript, @types/node), then `npm start` and `npm run typecheck`.

import { existsSync } from "node:fs";
import { mkdir, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { npmScope, publishedNpmName } from "../coordinates.mjs";
import { heldNameUses } from "../stage-npm.mjs";
import { documentedOutput } from "./install-fixtures.mjs";
import { isolatedNpmEnv, npmCommand, run } from "./npm.mjs";

export const HELD_NAMES = /(?:^|[/"'`\s])(@omega\/[a-z0-9-]+|omega[-_]agents)\b/;
const DOCUMENTED_TRIO =
  'omega="node $PWD/packages/cli/dist/index.js" && $omega init "$TMPDIR/greeter" > /dev/null && cd "$TMPDIR/greeter" && $omega validate --spec omega.agent.json && $omega run --spec omega.agent.json --input hello && $omega eval --spec omega.agent.json --suite omega.eval.json | head -n 5';

async function filesUnder(root, base = root, out = []) {
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules") await filesUnder(full, base, out);
    } else if (entry.isFile()) out.push(path.relative(base, full));
  }
  return out.sort();
}

function expectOk(result, what) {
  if (result.code !== 0) throw new Error(`${what} exited ${result.code}\n${result.stdout.slice(-2000)}\n${result.stderr.slice(-2000)}`);
  return result;
}

export async function probeOmegaInit({ omega, dist, version, registry, authLine, publicRegistry, sourceRoot, work, env, decoyMarker, log = () => {} }) {
  const core = publishedNpmName(dist, "@omega/core");
  const parent = path.join(work, "init");
  const project = path.join(parent, "greeter");
  const report = { core, project: project.replace(work, "<work>") };
  await mkdir(parent, { recursive: true });

  // Until the @future-agi packages are published, an installed CLI's init refuses registry pins; this
  // proof's registry has them, so the init call alone names the release's own core pin, written exactly as given.
  const init = await run(omega, ["init", "greeter"], { cwd: parent, env: { ...env, OMEGA_INIT_CORE_DEPENDENCY: version } });
  expectOk(init, "omega init greeter");
  if (/warning/i.test(init.stderr)) throw new Error(`omega init warned:\n${init.stderr}`);
  // The summary's next-steps block starts "Next:" (RC walk 3 R2; "Next commands" before it).
  const at = init.stdout.indexOf("\nNext:") >= 0 ? init.stdout.indexOf("\nNext:") : init.stdout.indexOf("Next commands");
  const next = at >= 0 ? init.stdout.slice(at) : "";
  if (!/^ {2}npm install(?: {2,}\S.*)?$/m.test(next) || /\bpnpm\b/.test(next)) throw new Error(`the next commands are not npm's:\n${next || init.stdout}`);

  const manifest = JSON.parse(await readFile(path.join(project, "package.json"), "utf8"));
  if (JSON.stringify(manifest.dependencies) !== JSON.stringify({ [core]: version })) {
    throw new Error(`the project depends on ${JSON.stringify(manifest.dependencies)}, expected {"${core}":"${version}"}`);
  }
  if (manifest.scripts?.prepack !== "npm run check:scaffold") throw new Error(`prepack is ${manifest.scripts?.prepack}`);
  const files = await filesUnder(project);
  const labels = [];
  for (const file of files) {
    const text = await readFile(path.join(project, file), "utf8");
    const strict = file === "package.json" || /\.[cm]?ts$/.test(file);
    const mention = HELD_NAMES.exec(text);
    if (strict && mention) throw new Error(`${file} names ${mention[1]}`);
    const uses = heldNameUses(text);
    if (uses.length > 0) throw new Error(`${file} installs, imports or depends on a held name: ${uses.join(", ")}`);
    for (const match of text.matchAll(new RegExp(HELD_NAMES.source, "g"))) labels.push(`${file}: ${match[1]}`);
  }
  report.labelMentions = labels;
  for (const source of ["quickstart.ts", "tools.ts", "skills.ts"]) {
    if (!(await readFile(path.join(project, source), "utf8")).includes(`from ${JSON.stringify(core)}`)) throw new Error(`${source} does not import ${core}`);
  }
  report.files = files.length;
  log(`omega init wrote ${files.length} files on ${core}@${version}`);

  const page = await readFile(path.join(sourceRoot, "docs", "public-docs", "get-started", "project-structure.md"), "utf8");
  const documented = documentedOutput(page, DOCUMENTED_TRIO);
  const validate = expectOk(await run(omega, ["validate", "--spec", "omega.agent.json"], { cwd: project, env }), "omega validate");
  const agentRun = expectOk(await run(omega, ["run", "--spec", "omega.agent.json", "--input", "hello"], { cwd: project, env }), "omega run");
  const evaluation = expectOk(await run(omega, ["eval", "--spec", "omega.agent.json", "--suite", "omega.eval.json"], { cwd: project, env }), "omega eval");
  const printed = [validate.stdout.trimEnd(), agentRun.stdout.trimEnd(), evaluation.stdout.split("\n").slice(0, 5).join("\n")].join("\n");
  if (printed !== documented) throw new Error(`the documented commands printed:\n${printed}\ndocumented:\n${documented}`);
  report.documented = printed.split("\n");

  const scope = npmScope(dist);
  const userEnv = {
    ...(await isolatedNpmEnv(path.join(work, "init-home"), [`registry=${publicRegistry}`, `${scope}:registry=${registry}`, `@omega:registry=${registry}`, authLine])),
    OMEGA_DECOY_MARKER: decoyMarker
  };
  expectOk(await run(npmCommand(), ["install", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: project, env: userEnv }), "npm install (the generated project)");
  const lock = JSON.parse(await readFile(path.join(project, "package-lock.json"), "utf8"));
  const entries = Object.entries(lock.packages ?? {}).filter(([key]) => key !== "");
  const held = entries.filter(([key]) => HELD_NAMES.test(key));
  if (held.length > 0) throw new Error(`the project's lockfile has held names: ${held.map(([key]) => key).join(", ")}`);
  const omegaEntries = entries.filter(([key]) => key.startsWith(`node_modules/${scope}/`));
  const stray = omegaEntries.filter(([, entry]) => !String(entry.resolved ?? "").startsWith(registry));
  if (omegaEntries.length === 0 || stray.length > 0) throw new Error(`Omega packages must resolve from ${registry}: ${JSON.stringify(omegaEntries.map(([key, entry]) => [key, entry.resolved]))}`);
  report.installed = { omega: omegaEntries.map(([key, entry]) => `${key.replace(/^node_modules\//, "")}@${entry.version}`), total: entries.length };

  const start = expectOk(await run(npmCommand(), ["start", "--silent"], { cwd: project, env: userEnv, timeoutMs: 180_000 }), "npm start");
  if (!start.stdout.includes("hello from greeter")) throw new Error(`npm start printed:\n${start.stdout}`);
  expectOk(await run(npmCommand(), ["run", "typecheck", "--silent"], { cwd: project, env: userEnv, timeoutMs: 300_000 }), "npm run typecheck");
  if (existsSync(decoyMarker)) throw new Error(await readFile(decoyMarker, "utf8"));
  report.start = start.stdout.trim().split("\n").at(-1);
  log(`npm install, npm start ("${report.start}") and npm run typecheck pass`);
  return report;
}
