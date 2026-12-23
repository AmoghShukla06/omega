#!/usr/bin/env node
// Prove the release's own `curl | sh` installer gives a user an omega that never runs a third party's
// `@omega/*` package, writes projects on the published names only, and updates itself.
//
//   node scripts/release/release-installer-proof.mjs --release <build-release out> --bundle packages/cli/dist-bundle --work <empty dir> [--receipt <file>]
//
// The installer is <release>/release-server/install.sh, byte for byte the copy MANIFEST.json records
// (stamped with releaseServer.baseUrl). A loopback release server serves `npm pack` of the bundle as
// the channel head, and the installer runs in an isolated HOME with OMEGA_RELEASE_BASE_URL pointing at
// that server (the stamped host serves nothing before the launch gate). Then:
//   - plants under every @omega/* workspace name in HOME/node_modules, an ancestor of the install and
//     of the project (lib/held-name-plants.mjs), with a positive control from the installed package;
//   - `omega --version` and `--help` with the plants present: nothing they hold runs;
//   - `omega chat --backend echo` with no input prints something and exits 0: every installed omega starts a new version
//     this way before it accepts it (chatStartProblem in packages/cli/src/update/staged-install.ts);
//   - `omega init greeter`: no warning, npm next commands, dependencies exactly the published core
//     library at the bundle's version, and quickstart.ts, tools.ts and skills.ts import that name and
//     no held name;
//   - `node tools.ts` in the generated project before any install: it cannot find the published core
//     library, and no plant runs (the import resolves the published name only);
//   - `omega update --check` with no OMEGA_RELEASE_BASE_URL reaches the server the installer recorded;
//     `--yes` swaps to the next patch version through the same command and receipts, then finds it up
//     to date, and `omega update rollback` puts the installed version back; no output names an @omega/*
//     package, and no update output an npm install command;
//   - the clone installer (install.sh uninstall) recognises the install as its own and removes it.
// Exits 1 on the first failed check.

import { createHash } from "node:crypto";
import { mkdir, readFile, readlink, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { DISTRIBUTION_FILE, REPO_ROOT, loadDistribution, publishedNpmName, releaseServerBaseUrl } from "./coordinates.mjs";
import { STAMP_LINE } from "./installer-stamp.mjs";
import { heldWorkspaceNames, plantHeldNames, plantRecord, positiveControl } from "./lib/held-name-plants.mjs";
import { HELD_NAMES } from "./lib/init-probe.mjs";
import { npmCommand, run, runChecked } from "./lib/npm.mjs";
import { heldNameUses } from "./stage-npm.mjs";
import { nextPatchVersion, releaseServer, repackBundle } from "./installer-update-proof.mjs";

const NPM_COMMAND = /\bnpm\s+(?:i|install)\b/;
const HELD = /@omega\/[a-z0-9-]+/;

export async function releaseInstallerProof({ releaseDir, bundle, work, sourceRoot = REPO_ROOT, config = DISTRIBUTION_FILE, clone = path.join(REPO_ROOT, "install.sh"), log = (line) => process.stdout.write(`${line}\n`) }) {
  const dist = loadDistribution(config);
  const core = publishedNpmName(dist, "@omega/core");
  const installer = path.join(releaseDir, "release-server", "install.sh");
  const manifest = JSON.parse(await readFile(path.join(releaseDir, "npm", "MANIFEST.json"), "utf8"));
  const installerText = await readFile(installer, "utf8");
  const { version } = JSON.parse(await readFile(path.join(bundle, "package.json"), "utf8"));
  const next = nextPatchVersion(version);
  const home = path.join(work, "home");
  const binDir = path.join(home, ".local", "bin");
  const installDir = path.join(home, ".local", "share", "omega");
  const omega = path.join(binDir, "omega");
  const marker = path.join(work, "plants-ran.log");
  const receipt = { version, next, core, installer: { sha256: manifest.installer?.sha256, baseUrl: manifest.installer?.baseUrl }, platform: `${process.platform}-${process.arch}`, node: process.version, checks: [] };
  const check = async (name, action) => {
    const detail = await action();
    const ran = await plantRecord(marker);
    receipt.checks.push({ name, ok: ran === "", ...(detail ? { detail } : {}), ...(ran === "" ? {} : { plantsRan: ran.split("\n") }) });
    log(`${ran === "" ? "ok  " : "FAIL"} ${name}${detail ? ` — ${JSON.stringify(detail).slice(0, 200)}` : ""}`);
    if (ran !== "") throw new Error(`${name}: a planted @omega/* package ran:\n${ran}`);
  };
  const expect = (ok, what, detail) => {
    if (!ok) throw new Error(`${what}: ${JSON.stringify(detail).slice(0, 2500)}`);
  };

  const server = await releaseServer();
  // Every output omega printed, and the update command's alone (its output must name no npm command).
  const outputs = [];
  const updateOutputs = [];
  let installed = false;
  const env = { PATH: process.env.PATH, HOME: home, LANG: process.env.LANG ?? "C", TMPDIR: path.join(work, "tmp"), GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig"), GIT_CONFIG_NOSYSTEM: "1", NPM_CONFIG_UPDATE_NOTIFIER: "false", OMEGA_NO_UPDATE_CHECK: "1" };
  const omegaRun = async (args, cwd, extra = {}) => {
    const result = await run(omega, args, { cwd, env: { ...env, ...extra } });
    outputs.push(`${result.stdout}${result.stderr}`);
    if (args[0] === "update") updateOutputs.push(`${result.stdout}${result.stderr}`);
    return result;
  };
  try {
    const sha = createHash("sha256").update(installerText).digest("hex");
    const stamp = installerText.split("\n").find((line) => line.startsWith("DEFAULT_BASE_URL="));
    const stampedWith = releaseServerBaseUrl(dist);
    // With no release server configured (releaseServer.baseUrl empty) the release carries the unstamped copy,
    // which refuses to run without a server; the install below names the loopback one either way.
    const stampMatches = stampedWith === "" ? stamp === STAMP_LINE && manifest.installer?.stamped === false : stamp?.startsWith(`DEFAULT_BASE_URL="${stampedWith}"`);
    expect(sha === manifest.installer?.sha256 && stampMatches, stampedWith === "" ? "the installer is the unstamped copy MANIFEST.json records" : "the installer is the stamped copy MANIFEST.json records", { sha, recorded: manifest.installer, stamp });
    await mkdir(env.TMPDIR, { recursive: true });
    await mkdir(path.join(home, "projects"), { recursive: true });
    await mkdir(path.join(work, "packed"), { recursive: true });
    const packed = await runChecked(npmCommand(), ["pack", "--json", "--ignore-scripts", "--pack-destination", path.join(work, "packed")], { cwd: bundle, env: { ...env, NPM_CONFIG_CACHE: path.join(work, "npm-cache") } });
    const bytes = await readFile(path.join(work, "packed", JSON.parse(packed.stdout)[0].filename));
    server.offer({ version, sha256: createHash("sha256").update(bytes).digest("hex"), bytes });

    const install = await run("sh", [installer], { cwd: work, env: { ...env, OMEGA_RELEASE_BASE_URL: server.url } });
    installed = install.code === 0;
    expect(installed && (await readlink(omega).catch(() => "")) === path.join(installDir, "node_modules", ".bin", "omega"), "the stamped installer installs into install.sh's layout", { exit: install.code, tail: `${install.stdout}${install.stderr}`.slice(-1200) });
    const owner = await readFile(path.join(installDir, ".omega-install-owner"), "utf8");
    const recorded = await readFile(path.join(installDir, ".omega-release-source"), "utf8");
    receipt.install = { requests: [...server.requests], recorded: recorded.trim().split("\n") };
    log(`ok   the stamped installer installed ${version} from ${server.url} (${server.requests.join(", ")})`);

    const names = await heldWorkspaceNames(sourceRoot);
    await plantHeldNames(path.join(home, "node_modules"), names, marker);
    receipt.planted = { names: names.length, where: "<home>/node_modules" };
    receipt.control = await positiveControl(path.join(installDir, "node_modules", "@omega", "cli"), marker, { env });
    log(`ok   positive control: of the ${names.length} plants, @omega/core (import) and @omega/bench (require) load from the installed package directory`);

    await check("omega --version and --help from the stamped installer's copy", async () => {
      const shown = await omegaRun(["--version"], path.join(home, "projects"));
      const help = await omegaRun(["--help"], path.join(home, "projects"));
      expect(shown.code === 0 && shown.stdout.trim() === version && help.code === 0 && /\bomega dev\b/.test(help.stdout), "omega --version and --help", { shown, help: help.stderr.slice(-800) });
      return { version: shown.stdout.trim() };
    });

    await check("omega chat --backend echo starts with no input, as an update checks it", async () => {
      const chat = await omegaRun(["chat", "--backend", "echo"], path.join(home, "projects"), { OMEGA_HOME: path.join(work, "chat-home"), OMEGA_TELEMETRY: "0", DO_NOT_TRACK: "1", OMEGA_NO_AUTO_UPDATE: "1" });
      expect(chat.code === 0 && chat.stdout.trim() !== "", "omega chat starts and prints its start screen", { exit: chat.code, stdout: chat.stdout.slice(-400), stderr: chat.stderr.slice(-800) });
      return { exit: chat.code };
    });

    const greeter = path.join(home, "projects", "greeter");
    await check("omega init greeter writes a project on the published core library only", async () => {
      // The bundle's own core pin for this call only: an installed CLI's init refuses registry pins until the
      // @future-agi packages are published.
      const init = await omegaRun(["init", "greeter"], path.join(home, "projects"), { OMEGA_INIT_CORE_DEPENDENCY: version });
      const nextIdx = init.stdout.indexOf("Next:\n") >= 0 ? init.stdout.indexOf("Next:\n") : init.stdout.indexOf("Next commands");
      const nextCommands = nextIdx >= 0 ? init.stdout.slice(nextIdx) : "";
      expect(init.code === 0 && !/warning/i.test(init.stderr) && nextIdx >= 0 && /^ {2}npm install\b/m.test(nextCommands) && !/\bpnpm\b/.test(nextCommands), "omega init (exit, no warning, npm next commands)", { exit: init.code, stderr: init.stderr, next: nextCommands, stdout: init.stdout.slice(-800) });
      const project = JSON.parse(await readFile(path.join(greeter, "package.json"), "utf8"));
      expect(JSON.stringify(project.dependencies) === JSON.stringify({ [core]: version }) && project.overrides === undefined && project.pnpm === undefined, "the generated dependencies", project);
      for (const source of ["quickstart.ts", "tools.ts", "skills.ts", "package.json"]) {
        const text = await readFile(path.join(greeter, source), "utf8");
        const held = HELD_NAMES.exec(text);
        expect(held === null && heldNameUses(text).length === 0, `${source} names no held package`, held?.[1]);
        if (source !== "package.json") expect(text.includes(`from ${JSON.stringify(core)}`), `${source} imports ${core}`, text.slice(0, 300));
      }
      return { dependencies: project.dependencies };
    });

    await check("node tools.ts before any install cannot reach a plant: it looks for the published core library", async () => {
      const ran = await run(process.execPath, ["tools.ts"], { cwd: greeter, env });
      expect(ran.code !== 0 && ran.stderr.includes("ERR_MODULE_NOT_FOUND") && ran.stderr.includes(`'${core}'`), "the generated code resolves the published name", { exit: ran.code, stderr: ran.stderr.slice(-800) });
      return { exit: ran.code, error: ran.stderr.split("\n").find((line) => line.includes("Cannot find package"))?.trim() };
    });

    await check("omega update finds the server the installer recorded and swaps to the next version in place", async () => {
      const newer = await repackBundle(bundle, work, "newer", next);
      server.offer({ version: next, sha256: newer.sha256, bytes: newer.bytes });
      let sent = server.requests.length;
      const offered = await omegaRun(["update", "--check"], home);
      expect(offered.code === 0 && offered.stdout.includes(`omega ${next} is available`) && server.requests.slice(sent).join(",") === "GET /stable/latest.json", "--check reads the recorded server", { out: offered.stdout, requests: server.requests.slice(sent) });
      sent = server.requests.length;
      const update = await omegaRun(["update", "--yes"], home);
      expect(update.code === 0 && update.stdout.includes(`updated omega ${version} → ${next}`) && server.requests.slice(sent).join(",") === `GET /stable/latest.json,GET /stable/omega-cli-${next}.tgz`, "--yes swaps", { out: `${update.stdout}${update.stderr}`, requests: server.requests.slice(sent) });
      const after = await omegaRun(["--version"], home);
      const ownerAfter = await readFile(path.join(installDir, ".omega-install-owner"), "utf8");
      const link = await readlink(omega);
      expect(after.stdout.trim() === next && ownerAfter === owner && link === path.join(installDir, "node_modules", ".bin", "omega"), "the same command runs the new version, receipt and link untouched", { version: after.stdout, link });
      sent = server.requests.length;
      const current = await omegaRun(["update", "--yes"], home);
      expect(current.code === 0 && current.stdout.includes("up to date") && server.requests.slice(sent).join(",") === "GET /stable/latest.json", "--yes again finds it up to date", { out: current.stdout });
      const rollback = await omegaRun(["update", "rollback"], home);
      const rolledBack = await omegaRun(["--version"], home);
      expect(rollback.code === 0 && rollback.stdout.includes(`rolled back omega ${next} → ${version}`) && rolledBack.stdout.trim() === version, "rollback puts the installed version back", { out: `${rollback.stdout}${rollback.stderr}`, version: rolledBack.stdout });
      const offending = [...outputs.filter((text) => HELD.test(text)), ...updateOutputs.filter((text) => NPM_COMMAND.test(text))];
      expect(offending.length === 0, "no output names an @omega/* package, and no update output an npm install command", offending.map((text) => text.slice(0, 300)));
      return { from: version, to: next, rollback: `${rollback.stdout}${rollback.stderr}`.trim().split("\n").slice(0, 2) };
    });
    receipt.requests = server.requests;
    receipt.ok = true;
  } catch (error) {
    receipt.ok = false;
    receipt.error = String(error.message ?? error).slice(0, 4000);
  } finally {
    server.server.close();
    if (installed) {
      const uninstall = await run("bash", [clone, "uninstall"], { cwd: work, env: { ...env, OMEGA_BIN_DIR: binDir, OMEGA_INSTALL_DIR: installDir } });
      const linkGone = (await readlink(omega).catch(() => null)) === null;
      receipt.uninstall = { exit: uninstall.code, commandLinkRemoved: linkGone, tail: `${uninstall.stdout}${uninstall.stderr}`.slice(-600) };
      log(`${uninstall.code === 0 && linkGone ? "ok  " : "FAIL"} install.sh uninstall recognises the release installer's copy as its own and removes it`);
      if (receipt.ok && !(uninstall.code === 0 && linkGone)) {
        receipt.ok = false;
        receipt.error = `install.sh uninstall: ${JSON.stringify(receipt.uninstall)}`;
      }
    }
    await rm(path.join(work, "packed"), { recursive: true, force: true });
    await rm(path.join(work, "npm-cache"), { recursive: true, force: true });
  }
  return receipt;
}

async function main() {
  const { values } = parseArgs({ options: { release: { type: "string" }, bundle: { type: "string" }, work: { type: "string" }, receipt: { type: "string" }, source: { type: "string" }, config: { type: "string" } } });
  if (!values.release || !values.bundle || !values.work) {
    process.stderr.write("usage: release-installer-proof.mjs --release <build-release out> --bundle <packages/cli/dist-bundle> --work <empty dir> [--receipt <file>] [--source <repo root>] [--config <distribution.json>]\n");
    process.exit(2);
  }
  const receipt = await releaseInstallerProof({
    releaseDir: path.resolve(values.release),
    bundle: path.resolve(values.bundle),
    work: path.resolve(values.work),
    sourceRoot: values.source ? path.resolve(values.source) : REPO_ROOT,
    config: values.config ? path.resolve(values.config) : DISTRIBUTION_FILE
  });
  if (values.receipt) await writeFile(values.receipt, `${JSON.stringify(receipt, null, 2)}\n`);
  process.stdout.write(`release installer proof ${receipt.ok ? "PASSED" : `FAILED: ${receipt.error}`} (${receipt.checks.filter((entry) => entry.ok).length}/${receipt.checks.length} checks, uninstall exit ${receipt.uninstall?.exit}, on ${receipt.platform}, ${receipt.node})\n`);
  process.exit(receipt.ok ? 0 : 1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname) {
  main().catch((error) => {
    process.stderr.write(`release-installer-proof failed: ${error.stack ?? error}\n`);
    process.exit(1);
  });
}
