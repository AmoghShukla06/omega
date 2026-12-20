// The setup checks the Installation and CLI pages tell a new user to run, run the same way: the
// checkout's built CLI, in an empty home directory, with no model credential.
import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { CLI, freshDir, main, omega } from "./omega-cli.ts";

const CLI_PACKAGE = JSON.parse(readFileSync(new URL("../../../packages/cli/package.json", import.meta.url), "utf8")) as { version: string };
const CORE_DIST = new URL("../../../packages/core/dist/index.js", import.meta.url);

test("omega --version prints the CLI's package version", async () => {
  const run = await main();
  assert.equal(run.status, 0);
  assert.equal(run.stdout.trim(), CLI_PACKAGE.version);
});

test("the omega shell function from Installation keeps working after cd", (t) => {
  const elsewhere = freshDir();
  t.after(() => rmSync(elsewhere, { recursive: true, force: true }));
  const repo = new URL("../../../", import.meta.url).pathname;
  const script = [
    'omega_checkout="$PWD"',
    'omega() { node "$omega_checkout/packages/cli/dist/index.js" "$@"; }',
    `cd ${JSON.stringify(elsewhere)}`,
    "omega --version"
  ].join("\n");
  const run = spawnSync("bash", ["-c", script], { cwd: repo, encoding: "utf8", env: { ...process.env, NODE_NO_WARNINGS: "1", OMEGA_NO_UPDATE_CHECK: "1" } });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), CLI_PACKAGE.version);
});

/** The body of the first fence after the heading `heading` on a Get started page. */
function pageBlock(page: string, heading: string): string {
  const lines = readFileSync(new URL(`../../../docs/public-docs/get-started/${page}`, import.meta.url), "utf8").split("\n");
  const at = lines.indexOf(heading);
  assert.notEqual(at, -1, `${page} has the heading ${heading}`);
  const open = lines.findIndex((line, index) => index > at && line.startsWith("```"));
  const close = lines.findIndex((line, index) => index > open && line === "```");
  return lines.slice(open + 1, close).join("\n");
}

/** The bash on this machine, as an absolute path. */
const BASH = ["/bin/bash", "/usr/bin/bash", ...(process.env.PATH ?? "").split(":").filter(Boolean).map((dir) => join(dir, "bash"))].find((path) => existsSync(path));

/**
 * A directory holding only links to `node` and `bash`, to use as the whole PATH. A global `omega` installed next to
 * Node (Node's tarball plus `npm i -g`, or a distro Node in /usr/bin) is then out of sight, as it is for a user who
 * has only the shell function.
 */
function bareBin(dir: string): string {
  const bin = join(dir, "bin");
  mkdirSync(bin);
  symlinkSync(process.execPath, join(bin, "node"));
  symlinkSync(BASH!, join(bin, "bash"));
  return bin;
}

/** Runs the Installation page's shell function, then `bash script.sh` (which calls `omega --version`), with `path` as PATH. */
function functionThenScript(elsewhere: string, path: string) {
  const repo = new URL("../../../", import.meta.url).pathname;
  writeFileSync(join(elsewhere, "script.sh"), "omega --version\n");
  const script = [
    'omega_checkout="$PWD"',
    'omega() { node "$omega_checkout/packages/cli/dist/index.js" "$@"; }',
    `bash ${JSON.stringify(join(elsewhere, "script.sh"))}`
  ].join("\n");
  return spawnSync(BASH!, ["-c", script], { cwd: repo, encoding: "utf8", env: { PATH: path, HOME: elsewhere, NODE_NO_WARNINGS: "1" } });
}

test("a script cannot see the omega shell function: bash script.sh fails with command not found (known positive)", (t) => {
  assert.ok(BASH, "bash is installed");
  const elsewhere = freshDir();
  t.after(() => rmSync(elsewhere, { recursive: true, force: true }));
  const run = functionThenScript(elsewhere, bareBin(elsewhere));
  assert.equal(run.status, 127, run.stdout + run.stderr);
  assert.match(run.stderr, /omega: command not found/);
});

test("the known positive above is not a false pass: an omega on PATH beside node would answer the script", (t) => {
  assert.ok(BASH, "bash is installed");
  const elsewhere = freshDir();
  t.after(() => rmSync(elsewhere, { recursive: true, force: true }));
  // A global install next to Node, as `npm i -g` leaves it beside a tarball Node.
  const bin = bareBin(elsewhere);
  writeFileSync(join(bin, "omega"), "#!/bin/sh\necho global-omega\n");
  chmodSync(join(bin, "omega"), 0o755);
  const run = functionThenScript(elsewhere, bin);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.equal(run.stdout.trim(), "global-omega");
});

test("the omega command from the CLI page's scripts-and-CI block runs in a child bash, from any directory", (t) => {
  const home = freshDir();
  const elsewhere = freshDir();
  t.after(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(elsewhere, { recursive: true, force: true });
  });
  const repo = new URL("../../../", import.meta.url).pathname.replace(/\/$/, "");
  const block = pageBlock("cli-workflows.md", "## An `omega` command for scripts and CI");
  const path = `${home}/.local/bin:${dirname(process.execPath)}:/usr/bin:/bin`;
  const env = { PATH: path, HOME: home, NODE_NO_WARNINGS: "1", OMEGA_NO_UPDATE_CHECK: "1" };
  // install.sh links ~/.local/bin/omega to its installed copy; the block must replace the link, not
  // write through it into that copy.
  const installed = join(elsewhere, "installed-omega");
  writeFileSync(installed, "#!/bin/sh\necho installed copy\n");
  mkdirSync(join(home, ".local/bin"), { recursive: true });
  symlinkSync(installed, join(home, ".local/bin/omega"));
  const made = spawnSync("bash", ["-c", block], { cwd: repo, encoding: "utf8", env });
  assert.equal(made.status, 0, made.stdout + made.stderr);
  assert.equal(made.stdout.trim(), `${home}/.local/bin/omega`, "command -v omega prints the script the block wrote");
  writeFileSync(join(elsewhere, "script.sh"), "omega --version\n");
  const run = spawnSync("bash", [join(elsewhere, "script.sh")], { cwd: elsewhere, encoding: "utf8", env });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), CLI_PACKAGE.version);
  assert.equal(readFileSync(installed, "utf8"), "#!/bin/sh\necho installed copy\n", "the linked copy is untouched");
  assert.equal(lstatSync(join(home, ".local/bin/omega")).isSymbolicLink(), false);
  assert.match(readFileSync(join(home, ".local/bin/omega"), "utf8"), new RegExp(`^#!/bin/sh\nexec node "${repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/packages/cli/dist/index\\.js" "\\$@"\n$`));
});

test("omega doctor exits 0 in an empty home, warns only that no model is connected, and writes nothing", (t) => {
  const home = freshDir();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const text = omega(["doctor"], { cwd: home });
  assert.equal(text.status, 0);
  assert.match(text.stdout, /^omega doctor — checking your setup/);
  for (const group of ["core", "model", "mcp", "project"]) assert.match(text.stdout, new RegExp(`^  ${group}$`, "m"));
  assert.match(text.stdout, /▲ AI connection · none connected .* fix: omega login/);

  const json = omega(["doctor", "--json"], { cwd: home });
  const report = JSON.parse(json.stdout) as { ok: boolean; checks: { id: string; status: string }[] };
  assert.equal(report.ok, true);
  // The host sandbox row depends on the machine (it appears where this host cannot confine chat's shell, as on stock
  // Ubuntu 24.04); packages/cli/src/doctor/host-sandbox.test.ts pins it on simulated hosts.
  assert.deepEqual(report.checks.filter((check) => check.status !== "ok" && check.id !== "host-sandbox").map((check) => check.id), ["credentials"]);
  assert.deepEqual(readdirSync(home), [], "omega doctor only reads");
});

test("omega first-run status needs a project that omega init created", (t) => {
  const home = freshDir();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const run = omega(["first-run", "status"], { cwd: home });
  assert.equal(run.status, 1);
  assert.match(run.stdout + run.stderr, /this directory was not created by omega init/);
});

test("the login, setup, update and completions commands the CLI page names answer --help", (t) => {
  const home = freshDir();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const login = omega(["login", "--help"], { cwd: home });
  assert.equal(login.status, 0);
  assert.match(login.stdout, /omega login \[<vendor>\] \[--api-key \| --oauth \| --reuse\]/);
  assert.match(login.stdout, /~\/\.omega\/connect\.json/);
  assert.equal(omega(["setup", "--help"], { cwd: home }).status, 0);
  assert.match(omega(["update", "--help"], { cwd: home }).stdout, /omega update \[--check\] \[--yes\]/);
  const zsh = omega(["completions", "zsh"], { cwd: home });
  assert.equal(zsh.status, 0);
  assert.match(zsh.stdout, /omega/);
});

test("one omega chat turn on echo answers offline, and keeps its state in the working directory", (t) => {
  const home = freshDir();
  const project = freshDir();
  t.after(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  });
  const chat = omega(["chat", "--backend", "echo", "--json"], { cwd: project, home, input: "hello there\n" });
  assert.equal(chat.status, 0, chat.stderr);
  // Each stdout line is one JSON object. The turn is the one with `turn`; a housekeeping line such as
  // `{"worktreeSweep": ...}` can come first when another chat's leftovers were swept.
  const lines = chat.stdout.trim().split("\n").map((line) => JSON.parse(line) as { turn?: number; content?: string });
  const turn = lines.find((line) => line.turn === 1);
  assert.equal(turn?.content, "Echo: hello there", chat.stdout);
  // `.gitignore` keeps the directory out of git: it ignores every entry except the shareable ones.
  // host sandbox warning (fi-security ruling 12-01): the chat's memory is sealed, so it keeps no read log (no chat-memory.json.reads.jsonl).
  assert.deepEqual(readdirSync(join(project, ".omega")).sort(), [".gitignore", "chat-memory.json", "chat-memory.json.key", "chat-memory.json.tombstones.json", "chat-sessions.v2"]);
  assert.deepEqual(readdirSync(home), [], "nothing under ~/.omega");
});

test("a file of your own imports @omega/core by name inside the checkout, and by path outside it", (t) => {
  const outside = freshDir();
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const body = (from: string) =>
    `import { echoModel, runAgent } from ${JSON.stringify(from)};\n` +
    'const model = echoModel("my-model");\n' +
    'const result = await runAgent({ name: "Helper", instructions: "Answer in one sentence.", model: model.id }, "Weather in Lisbon?", { providers: [model] });\n' +
    "console.log(result.content);\n";
  const run = (file: string) => spawnSync(process.execPath, [file], { cwd: outside, encoding: "utf8", env: { ...process.env, NODE_NO_WARNINGS: "1" } });

  writeFileSync(join(outside, "by-name.mjs"), body("@omega/core"));
  const byName = run(join(outside, "by-name.mjs"));
  assert.notEqual(byName.status, 0);
  assert.match(byName.stderr, /ERR_MODULE_NOT_FOUND/);

  writeFileSync(join(outside, "by-path.mjs"), body(pathToFileURL(CORE_DIST.pathname).href));
  const byPath = run(join(outside, "by-path.mjs"));
  assert.equal(byPath.status, 0, byPath.stderr);
  assert.equal(byPath.stdout.trim(), "Echo: Weather in Lisbon?");
  assert.ok(CLI.endsWith("packages/cli/dist/index.js"));
});

test("Installation's Node-in-your-home-folder steps put the unpacked node first on PATH, with no root", (t) => {
  const home = freshDir();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const block = pageBlock("installation.md", "### If Node is missing or old");
  const file = /node-v[\d.]+-linux-x64\.tar\.xz/.exec(block)?.[0];
  assert.ok(file, "the block names the tarball");
  // A stand-in tarball with the layout nodejs.org ships (bin/node), so the steps run offline.
  const stage = join(home, "stage", "node-fixture", "bin");
  mkdirSync(stage, { recursive: true });
  writeFileSync(join(stage, "node"), "#!/bin/sh\necho v22.23.5\n", { mode: 0o755 });
  const work = join(home, "work");
  mkdirSync(work);
  const pack = spawnSync("tar", ["-cJf", join(work, file), "-C", join(home, "stage"), "node-fixture"], { encoding: "utf8" });
  if (pack.status !== 0) return t.skip(`tar -J is not available: ${pack.stderr}`);
  const steps = block.split("\n").map((line) => (line.startsWith("curl ") ? "true" : line)).join("\n");
  const run = spawnSync("bash", ["-c", steps], { cwd: work, encoding: "utf8", env: { PATH: "/usr/bin:/bin", HOME: home } });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), "v22.23.5");
});

test("Installation's npm-prefix steps put a global pnpm on PATH for a user who owns only their home folder", (t) => {
  const home = freshDir();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const block = pageBlock("installation.md", "Get pnpm with `corepack enable`: Node 22 ships corepack, which selects the pinned version. With a system Node, a non-root user gets `EACCES` from it and from `npm install -g`; a home-folder Node avoids that. Node 25+ omits corepack, so install pnpm with npm into a prefix you own:");
  assert.match(block, /^npm install -g pnpm@10\.12\.1$/m);
  // Offline: the install line becomes what npm does, a pnpm launcher in <prefix>/bin.
  const fake = 'mkdir -p "$(npm config get prefix)/bin" && printf \'#!/bin/sh\\necho 10.12.1\\n\' > "$(npm config get prefix)/bin/pnpm" && chmod +x "$(npm config get prefix)/bin/pnpm"';
  const steps = block.split("\n").map((line) => (line.startsWith("npm install -g ") ? fake : line)).join("\n");
  const path = `${dirname(process.execPath)}:/usr/bin:/bin`;
  const run = spawnSync("bash", ["-c", steps], { cwd: home, encoding: "utf8", env: { PATH: path, HOME: home } });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), "10.12.1");
});

test("The installation and support matrix link the Termux path and its no-sandbox boundary", () => {
  const installation = readFileSync(new URL("../../../docs/public-docs/get-started/installation.md", import.meta.url), "utf8");
  assert.match(installation, /^## \[Android\/Termux\]\(termux\.md\) \(best effort\)$/m);

  const support = readFileSync(new URL("../../../docs/public-docs/reference/supported-environments.md", import.meta.url), "utf8");
  assert.match(support, /\| Android\/Termux arm64 \| Not tested \| None; see \[Termux install steps\]\(\.\.\/get-started\/termux\.md\) \|/);

  const termux = readFileSync(new URL("../../../docs/public-docs/get-started/termux.md", import.meta.url), "utf8");
  assert.match(termux, /pkg update/);
  assert.match(termux, /pkg install nodejs/);
  assert.match(termux, /npm install --global @future-agi\/omega/);
  assert.match(termux, /omega doctor sandbox/);
  assert.match(termux, /omega init --sandbox none/);
  assert.match(termux, /not tested in CI/);
  assert.match(termux, /untrusted code/);
});
