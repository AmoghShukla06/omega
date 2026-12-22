// load-sites.mjs: every place the published CLI loads code goes through its one resolver, or names a
// builtin, a file the package ships, or the optional peer. Each refused shape below is one the published
// CLI shipped in an earlier round (C-CLI-DIST verify 3, 6 and 3-final).
import assert from "node:assert/strict";
import test from "node:test";
import { checkLoadSites, JS_LAUNCHERS, loadSitesReport, OPTIONAL_PEERS, RESOLVER_MODULE, SHELLS } from "./load-sites.mjs";

const RESOLVER = `// ${RESOLVER_MODULE}\nfunction importUserModule(u) { return import(u); }\nfunction forkOwn(s) { return fork(s, []); }\nconst n = process.execPath;\n`;

function check(chunk, { shipped, banner = "packages/cli/dist/x.js" } = {}) {
  const files = { "chunks/r.mjs": RESOLVER, "chunks/a.mjs": `// ${banner}\n${chunk}\n`, "chunks/b.mjs": "export {};\n", "omega.mjs": "export {};\n" };
  return checkLoadSites(files, { shipped: shipped ?? Object.keys(files) });
}

const kindsOf = (result) => result.sites.filter((site) => site.file === "chunks/a.mjs").map((site) => site.kind);

test("the resolver may load computed names and start JavaScript; its sites are counted, not refused", () => {
  const { problems, resolverSites } = check("export {};");
  assert.deepEqual(problems, []);
  assert.equal(resolverSites, 3);
});

test("a computed load outside the resolver is refused, however it is written", () => {
  for (const chunk of ["await import(url);", "require(name);", "__require(name);", "require2.resolve(spec);", "createRequire(x)(spec);", "createRequire(x).resolve(spec);", "import.meta.resolve(spec);", "await import(`./x-${y}.mjs`);"]) {
    const { problems } = check(chunk);
    assert.equal(problems.length, 1, chunk);
    assert.match(problems[0], /outside packages\/studio\/dist\/module-scope\.js/, chunk);
  }
});

test("a literal is allowed only when it cannot reach the user's tree", () => {
  for (const ok of ['import fs from "node:fs";', 'require("path");', 'await import("./b.mjs");', 'export * from "./b.mjs";', 'import { chromium } from "playwright";', 'await import("../omega.mjs");']) {
    assert.deepEqual(check(ok).problems, [], ok);
  }
  const refused = {
    'import x from "some-package";': /resolves a package from wherever omega is installed/,
    'require("bufferutil");': /resolves a package from wherever omega is installed/,
    'createRequire(m).resolve("tsx");': /resolves a package from wherever omega is installed/,
    'await import("./not-shipped.mjs");': /which the package does not ship/,
    'await import("@omega/core");': /third-party-held package/,
    'import "@omega/bench/x";': /third-party-held package/
  };
  for (const [chunk, reason] of Object.entries(refused)) {
    const { problems } = check(chunk);
    assert.equal(problems.length, 1, chunk);
    assert.match(problems[0], reason, chunk);
  }
  assert.deepEqual(OPTIONAL_PEERS, ["playwright"]);
});

test("starting JavaScript outside the resolver is refused: fork, a Worker, the Node executable, a package manager", () => {
  const refused = [
    "fork(entry, []);",
    "child_process.fork(entry);",
    "new Worker(source, { eval: true });",
    "spawn(process.execPath, [script]);",
    "const n = process.argv0;",
    'execFileSync("pnpm", ["--filter", "@x/cli", "build"]);',
    'spawnSync("/usr/local/bin/node", [script]);',
    'exec("npm install --prefix x");',
    'spawn("npx.cmd", ["tsx", "a.ts"]);',
    'const pm = "corepack"; spawn(pm, ["pnpm", "i"]);'
  ];
  for (const chunk of refused) {
    const { problems } = check(chunk);
    assert.equal(problems.length, 1, `${chunk}: ${problems.join("; ")}`);
    assert.match(problems[0], /starts JavaScript outside packages\/studio\/dist\/module-scope\.js/, chunk);
  }
  for (const ok of ['execFileSync("git", ["rev-parse", "HEAD"]);', 'spawn("docker", args);', "spawn(command, args);", "const m = /x/.exec(text);", 'sandbox.exec("npm test");']) {
    assert.deepEqual(check(ok).problems, [], ok);
  }
  // A command this check cannot reduce to any string is listed, so each one is read.
  for (const listed of ["spawn(command, args);", "spawnSync(step.command, step.args);", "for (const tool of tools) execFileSync(tool.bin, []);"]) {
    const result = check(listed);
    assert.deepEqual(kindsOf(result), ["computed-command"], listed);
    assert.equal(loadSitesReport(result).computedCommands.length, 1, listed);
  }
  assert.deepEqual(kindsOf(check('spawn("docker", args);')), []);
  assert.ok(JS_LAUNCHERS.includes("pnpm") && JS_LAUNCHERS.includes("node"));
});

test("the deploy runtime build that ran pnpm in a planted workspace is found through its parameter and caller", () => {
  // The shape agent-server's runtime-image.js shipped in 6c1429dcb: the command arrives as a parameter.
  const chunk = [
    "function stage(pnpm, root, target) {",
    '  const args = ["--filter=@omega/cli", "deploy", "--prod", target];',
    "  return new Promise((resolve) => { const child = spawn2(pnpm, args, { cwd: root }); child.on(\"close\", resolve); });",
    "}",
    'async function buildRuntimeImage(options) { await stage(options.pnpm ?? "pnpm", findOmegaWorkspace(), "/t"); }'
  ].join("\n");
  const { problems } = check(chunk, { banner: "packages/agent-server/dist/deploy/runtime-image.js" });
  assert.equal(problems.length, 1, problems.join("; "));
  assert.match(problems[0], /runtime-image\.js\): spawn2 \(launcher-command: pnpm\) starts JavaScript/);
  // A default value is followed the same way.
  assert.equal(check('function run(cmd = "yarn") { return spawn(cmd, []); }').problems.length, 1);
});

test("with no site inside the resolver the check cannot attribute sites, and says so", () => {
  const { problems } = checkLoadSites({ "omega.mjs": 'import fs from "node:fs";\n' });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /no load site is inside/);
});

test("a shell is a launcher: a JS launcher in its literal text is refused, and a computed command is listed", () => {
  const refused = [
    'exec("npm install");',
    'execSync(`pnpm --filter ${name} deploy`);',
    'spawn("sh", ["-c", "pnpm install"]);',
    'spawn("/bin/bash", ["-lc", `npx tsx ${file}`]);',
    'spawn("cmd.exe", ["/c", "yarn build"]);',
    'execFile("x", ["node", "y"], { shell: true });',
    'spawn("env", ["FOO=1", "node", script]);',
    'spawn("xargs", ["npm", "i"]);'
  ];
  for (const chunk of refused) {
    const { problems } = check(chunk);
    assert.equal(problems.length, 1, `${chunk}: ${problems.join("; ")}`);
    assert.match(problems[0], /launcher-command: [a-z]+.*starts JavaScript outside/, chunk);
  }
  for (const listed of ["exec(command);", "spawn(command, { cwd, shell: true });", 'spawn("sh", ["-lc", `command -v ${name}`]);', "execFileSync(cmd, args, { shell });"]) {
    const result = check(listed);
    assert.deepEqual(result.problems, [], listed);
    assert.deepEqual(kindsOf(result), ["shell-command"], listed);
    assert.equal(loadSitesReport(result).shellCommands.length, 1, listed);
  }
  // A launcher word in a non-wrapper's arguments is data (a commit message), not a program.
  assert.deepEqual(check('execFileSync("git", ["commit", "-m", "node and npm"]);').problems, []);
  assert.deepEqual(check('spawn("docker", ["run", "node:22", "node", "/srv/x.js"]);').problems, []);
  assert.ok(SHELLS.includes("sh") && SHELLS.includes("powershell"));
});

test("a call to a local helper or an injected executor named like child_process is not a child_process call", () => {
  for (const ok of ['const exec = (line) => line; exec("npm i");', 'function exec2(s) { return s; } exec2("pnpm i");', 'async function verify({ exec }) { await exec("npm test"); }', "function run(spawn) { return spawn(\"node\"); }"]) {
    assert.deepEqual(check(ok).problems, [], ok);
  }
  assert.equal(check('const { exec } = __require("child_process"); exec("npm i");').problems.length, 1);
  assert.equal(check('var spawn3 = require("node:child_process").spawn; spawn3("node", [s]);').problems.length, 1);
});

test("code made from a string is reported (the run-time guard governs its import()); vm and native add-ons are refused", () => {
  for (const chunk of ['const f = new Function("return 1");', "eval(source);", 'const g = Function("a", body);']) {
    const result = check(chunk);
    assert.deepEqual(result.problems, [], chunk);
    assert.deepEqual(kindsOf(result), ["code-from-string"], chunk);
    assert.equal(loadSitesReport(result).codeFromString.length, 1, chunk);
  }
  for (const chunk of ["vm.runInThisContext(code);", "runInNewContext(code, ctx);", "new vm.Script(code);", "new SourceTextModule(code);", "compileFunction(code, []);", "process.dlopen(m, file);"]) {
    const { problems } = check(chunk);
    assert.equal(problems.length, 1, `${chunk}: ${problems.join("; ")}`);
    assert.match(problems[0], /\((vm|native-addon)\) starts JavaScript outside/, chunk);
  }
});

test("every shipped file is classified: code nobody checked fails the check", () => {
  const files = { "chunks/r.mjs": RESOLVER };
  const ok = [
    "chunks/r.mjs", "package.json", "README.md", "CHANGELOG.md", "LICENSE",
    "studio-ui-app/index.html", "studio-ui-app/assets/x.js",
    "python-bridge/omega_bridge/bootstrap.py", "python-bridge/omega_bridge/adapters/langgraph.py",
    "node_runtime/runtime.mjs", "node_runtime/registry.mjs", "node_runtime/typescript-resolution.mjs",
    "node_runtime/adapters/langgraph-js.js"
  ];
  assert.deepEqual(checkLoadSites(files, { shipped: ok }).problems, []);
  const unknown = checkLoadSites(files, { shipped: [...ok, "bin/helper.py", "python-bridge/rogue.py", "native/addon.node"] }).problems;
  assert.equal(unknown.length, 3, unknown.join("; "));
  assert.ok(unknown.every((problem) => /cannot classify/.test(problem)));
  const unread = checkLoadSites(files, { shipped: [...ok, "chunks/extra.mjs", "python-bridge/runtimes.js", "node_runtime/rogue.mjs", "swap.sh"] }).problems;
  assert.equal(unread.length, 4, unread.join("; "));
  assert.ok(unread.every((problem) => /was not given to the check/.test(problem)));
});

test("a shipped shell script is read: the swap helper's two node commands pass, anything else fails", async () => {
  const { readFile } = await import("node:fs/promises");
  const swap = await readFile(new URL("../../packages/cli/scripts/apply-bundle-swap.sh", import.meta.url), "utf8");
  const scan = (script) => checkLoadSites({ "chunks/r.mjs": RESOLVER, "apply-bundle-swap.sh": script }, { shipped: ["chunks/r.mjs", "apply-bundle-swap.sh"] });
  const real = scan(swap);
  assert.deepEqual(real.problems, []);
  assert.deepEqual(real.sites.filter((site) => site.file === "apply-bundle-swap.sh").map((site) => site.kind), ["shell-script-inline-node", "shell-script-artifact-node"]);
  const prelude = 'set -eu\nSTAGE="${PARENT}/.stage"\ntar -xzf "${TARBALL}" -C "${STAGE}" --strip-components=1\n';
  const refused = {
    'npm install --prefix "${STAGE}"': /npm starts JavaScript/,
    'X="$(npx tsx "${STAGE}/a.ts")"': /npx starts JavaScript/,
    "V=`pnpm --version`": /pnpm starts JavaScript/,
    'node "${HOME}/x.js"': /node may run only a file under/,
    'node --require ./hook.cjs "${STAGE}/omega-launch.cjs"': /node may run only a file under/,
    'exec node "${TARBALL}"': /node may run only a file under/,
    'env FOO=1 node "$1"': /node may run only a file under/,
    "node -e \"$(cat x.js)\"": /not one single-quoted literal/,
    "node -e 'require(\"lodash\")'": /may name only Node builtins/,
    "node -e 'import(process.argv[1])'": /may name only Node builtins/,
    "sh -c 'node x.js'": /sh runs a script/,
    'eval "${CMD}"': /eval runs a script/,
    ". ./lib.sh": /\. runs a script/,
    "cat <<EOF\nnode x\nEOF": /heredoc/,
    '"${NODE_BIN}" "${STAGE}/omega-launch.cjs"': /named by an expansion/,
    "$(command -v node) x.js": /named by an expansion/,
    "`which npm` install": /named by an expansion/
  };
  for (const [line, reason] of Object.entries(refused)) {
    const { problems } = scan(`${prelude}${line}\n`);
    assert.ok(problems.length >= 1, line);
    assert.match(problems.join("; "), reason, line);
  }
  for (const ok of ["command -v node >/dev/null 2>&1 || die \"node is required\"", "# npm install would be wrong here", "printf 'run npm yourself\\n'", 'node "${STAGE}/omega-launch.cjs" --version', "node -e 'const fs = require(\"node:fs\"); fs.statSync(process.argv[1]);' \"${STAGE}/package.json\""]) {
    assert.deepEqual(scan(`${prelude}${ok}\n`).problems, [], ok);
  }
});

test("shipped JS files require #!/usr/bin/env node and reject #!/bin/sh or #!/usr/bin/env -S", () => {
  const scan = (launcher) => checkLoadSites(
    { "chunks/r.mjs": RESOLVER, "omega-launch.cjs": launcher },
    { shipped: ["chunks/r.mjs", "omega-launch.cjs"] },
  );
  assert.deepEqual(scan("#!/usr/bin/env node\nconsole.log(1);\n").problems, []);
  const posixPolyglot = scan("#!/bin/sh\n':' //; exec node -- \"$0\" \"$@\"\n'use strict';\nconsole.log(1);\n");
  assert.equal(posixPolyglot.problems.length, 1);
  assert.match(posixPolyglot.problems[0], /must start with #!\/usr\/bin\/env node/);
  const badShell = scan("#!/bin/sh\necho bad\n");
  assert.equal(badShell.problems.length, 1);
  assert.match(badShell.problems[0], /must start with #!\/usr\/bin\/env node/);
  const envS = scan("#!/usr/bin/env -S node --\nconsole.log(1);\n");
  assert.equal(envS.problems.length, 1);
  assert.match(envS.problems[0], /must start with #!\/usr\/bin\/env node/);
});
