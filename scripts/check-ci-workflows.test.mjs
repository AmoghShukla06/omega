// Keep the native platform smoke gates and the blocking Linux gates when CI jobs are reorganized.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CI = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8");
const POLICY = JSON.parse(readFileSync(join(ROOT, ".github/workflow-policy.json"), "utf8"));
const ACTIONS = JSON.parse(readFileSync(join(ROOT, "scripts/ci/security/actions.lock.json"), "utf8")).actions;

/** The exact text of an action reference as the actions lock pins it: `owner/repo@<commit> # <tag>`. */
function pinned(repo) {
  const entry = ACTIONS[repo];
  assert.ok(entry, `${repo} is in scripts/ci/security/actions.lock.json`);
  return `${repo}@${entry.commit} # ${entry.tag}`.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
}
// Every setup-node of ci.yml: Node 22 at 22.15 or later. pnpm check:rsi-firewall's grading-isolation test needs
// module.registerHooks and --frozen-intrinsics (22.15+); the docs' node-tested claim still reads the major, 22.
const CI_NODE_VERSION = '"22 >=22.15.0"';
const CI_NODE_LINE = 'node-version: "22 >=22\\.15\\.0"';

/** The text of one top-level job: from `  <name>:` to the next two-space-indented key or the end. */
function job(name) {
  const lines = CI.split("\n");
  const start = lines.findIndex((line) => line === `  ${name}:`);
  if (start === -1) return undefined;
  const end = lines.findIndex((line, index) => index > start && /^ {2}\S/.test(line));
  return lines.slice(start, end === -1 ? undefined : end).join("\n");
}

const PLATFORM_SMOKE_COMMANDS = [
  "pnpm build",
  "node packages/cli/scripts/bundle.mjs",
  "pnpm --filter @omega/cli exec vitest run src/chat/tui/golive-g3-input.test.tsx src/chat/tui/golive-g3-exit.test.tsx",
  "pnpm --filter @omega/core exec vitest run src/agent-toolkit.test.ts -t \"FULL SHELL\"",
  "pnpm --filter @omega/core exec vitest run src/sandbox-local-behaviour.test.ts -t \"refuses ../\"",
  "pnpm --filter @omega/cli exec vitest run src/chat/tui/source-encoding.test.ts",
  "pnpm --filter @omega/core exec vitest run src/mcp-stdio-deep.test.ts",
  "pnpm --filter @omega/cli exec vitest run src/update/update.test.ts -t \"start-notice helpers|cachedUpdateNotice\"",
  "node scripts/platform-smoke.mjs"
];

function assertPlatformSmoke(name, runner) {
  const source = job(name);
  assert.ok(source, `ci.yml has a ${name} job`);
  assert.match(source, new RegExp(`^ {4}runs-on: ${runner.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\\\$&")}$`, "m"));
  assert.match(source, /pnpm install --frozen-lockfile/);
  assert.match(source, new RegExp("^ {10}" + CI_NODE_LINE + "$", "m"));
  for (const command of PLATFORM_SMOKE_COMMANDS) assert.match(source, new RegExp(command.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\\\$&")), `${name} runs ${command}`);
}

test("Windows is a required platform job whose gating build is the one it has passed, with the full build reporting only", () => {
  assertPlatformSmoke("subagents-windows", "windows-latest");
  const windows = job("subagents-windows");
  assert.doesNotMatch(windows, /^ {4}continue-on-error:/m);
  assert.ok(POLICY.requiredChecks["ci.yml"].includes("subagents-windows"));
  assert.match(windows, /vitest run src\/subagents\.test\.ts/);
  assert.match(windows, /vitest run src\/subagent-command\.test\.ts/);
  const all = steps(windows).map((text) => ({ name: (text.match(/name: (.+)/) ?? [])[1], text }));
  const gatingBuild = all.find((step) => /^ {8}run: pnpm --filter "@omega\/cli\.\.\." build$/m.test(step.text));
  assert.ok(gatingBuild, "subagents-windows builds the CLI and its workspace dependencies");
  assert.doesNotMatch(gatingBuild.text, /continue-on-error/, "the filtered build gates");
  const fullBuild = all.find((step) => /^ {8}run: pnpm build$/m.test(step.text));
  assert.ok(fullBuild, "subagents-windows runs the full build");
  assert.match(fullBuild.text, /^ {8}continue-on-error: true$/m, "the full Windows build has never passed there, so it reports without gating");
  // Every native smoke step reports without gating until it has passed once on windows-latest; only the build of
  // the CLI and its dependencies, the setup-and-one-shell smoke and the two subagent suites gate.
  const smoke = all.filter((item) => / smoke$| bundle$/.test(item.name ?? "") && item.name !== "Run the Windows setup and one-shell smoke");
  assert.ok(smoke.length >= 8);
  for (const step of [fullBuild, ...smoke]) {
    assert.match(step.text, /^ {8}continue-on-error: true$/m, `${step.name ?? "the full build"} reports without gating on Windows`);
    // continue-on-error does not cover the job timeout: a hung report-only step must stop on its own timeout.
    assert.match(step.text, /^ {8}timeout-minutes: \d+$/m, `${step.name ?? "the full build"} has its own timeout`);
  }
  // The gating suites run right after the build they depend on, before any report-only step.
  const order = (pattern) => all.findIndex((step) => pattern.test(step.text));
  const firstReportOnly = all.findIndex((step) => /^ {8}continue-on-error: true$/m.test(step.text));
  assert.ok(order(/src\/subagents\.test\.ts/) > all.indexOf(gatingBuild));
  assert.ok(order(/src\/subagents\.test\.ts/) < firstReportOnly);
  assert.ok(order(/src\/subagent-command\.test\.ts/) < firstReportOnly);
});

test("macOS reports without gating and is not a required check yet", () => {
  assertPlatformSmoke("platform-macos", "macos-latest");
  assert.match(job("platform-macos"), /^ {4}continue-on-error: true$/m);
  assert.ok(!POLICY.requiredChecks["ci.yml"].includes("platform-macos"), "platform-macos stays out of requiredChecks while the job cannot fail the run");
});

test("every job of ci.yml runs Node 22 at 22.15 or later, and check:rsi-firewall keeps the grading-isolation test", () => {
  const versions = [...CI.matchAll(/^ +node-version: (.+)$/gm)].map((match) => match[1]);
  assert.ok(versions.length >= 9, "ci.yml sets up Node in every job");
  assert.deepEqual([...new Set(versions)], [CI_NODE_VERSION]);
  const scripts = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).scripts;
  for (const file of ["scripts/check-rsi-firewall.test.mjs", "scripts/check-rsi-firewall-stages.test.mjs", "scripts/check-rsi-grading-isolation.test.mjs", "scripts/check-rsi-harness-grading.test.mjs", "scripts/check-rsi-governance.test.mjs"]) {
    assert.ok(scripts["check:rsi-firewall"].includes(file), "pnpm check:rsi-firewall runs " + file);
  }
  assert.ok(runLines(job("verify") ?? "").some((line) => hasCommand(line, "pnpm check:rsi-firewall")), "the blocking verify job runs pnpm check:rsi-firewall");
});

test("the firewall step checks the Node floor of the range first and writes the exact Node version into the run receipt", () => {
  const floor = CI_NODE_VERSION.match(/>=(\d+\.\d+\.\d+)/)[1];
  assert.ok(runLines(job("verify") ?? "").includes("node scripts/check-node-floor.mjs " + floor + " && pnpm check:rsi-firewall"));
  // The script itself: the job summary ($GITHUB_STEP_SUMMARY, or --receipt) gets the exact version; outside the range fails.
  const dir = mkdtempSync(join(tmpdir(), "ci-node-floor-"));
  try {
    const receipt = join(dir, "summary.md");
    const run = (floorArg) => spawnSync(process.execPath, [join(ROOT, "scripts/check-node-floor.mjs"), floorArg], { encoding: "utf8", env: { ...process.env, GITHUB_STEP_SUMMARY: receipt } });
    const [major, minor] = process.versions.node.split(".").map(Number);
    assert.equal(run(major + ".0.0").status, 0);
    assert.ok(readFileSync(receipt, "utf8").includes("Node v" + process.versions.node + " meets"), "the receipt names the exact version");
    assert.equal(run(major + "." + (minor + 1) + ".0").status, 1, "a Node below the floor fails");
    assert.equal(run((major - 1) + ".0.0").status, 1, "another major fails");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the Windows job runs on every pull request and keeps a result artifact of both suites", () => {
  const windows = job("subagents-windows") ?? "";
  assert.match(CI, /^on:\n {2}pull_request:\n/m);
  assert.doesNotMatch(windows, /^ {4}if:/m);
  assert.match(windows, /vitest run src\/subagents\.test\.ts .*--reporter=json .*subagents-windows-core\.json/);
  assert.match(windows, /vitest run src\/subagent-command\.test\.ts .*--reporter=json .*subagents-windows-cli\.json/);
  assert.match(windows, /name: Run the CLI subagent command tests\n {8}[^\n]*\n? *if: \$\{\{ always\(\) \}\}/);
  const upload = windows.slice(windows.indexOf("actions/upload-artifact"));
  assert.match(windows, /^ {8}if: \$\{\{ always\(\) \}\}\n(?: {8}#[^\n]*\n)* {8}continue-on-error: true\n {8}uses: actions\/upload-artifact@/m);
  assert.match(upload, /name: subagents-windows-results/);
  assert.match(upload, /subagents-windows-core\.json/);
  assert.match(upload, /subagents-windows-cli\.json/);
});

test("the Windows and macOS jobs run on every pull request, independently of other jobs", () => {
  for (const name of ["subagents-windows", "platform-macos"]) {
    assert.doesNotMatch(job(name) ?? "", /^ {4}(?:if|needs):/m, `${name} must run independently`);
  }
  assert.doesNotMatch(job("subagents-windows") ?? "", /^ {4}continue-on-error:/m, "subagents-windows gates");
});

test("the Windows job gates merges and carries the setup and shell smoke", () => {
  const windows = job("subagents-windows") ?? "";
  assert.doesNotMatch(windows, /^ {4}continue-on-error: true$/m);
  assert.match(windows, /name: Run the Windows setup and one-shell smoke/);
  assert.match(windows, /node \$omega setup --answers/);
  assert.match(windows, /if \(\$LASTEXITCODE -ne 0\) \{ throw "omega setup exited with \$LASTEXITCODE" \}/);
  assert.match(windows, /if \(-not \(\(\$chat -join "`n"\) -match "OMEGA_WINDOWS_SETUP_SHELL_OK"\)\)/);
});

test("the main verify job still runs on Linux", () => {
  const verify = job("verify");
  assert.ok(verify);
  assert.match(verify, /^ {4}runs-on: ubuntu-24.04$/m);
  assert.match(verify, /^ {8}run: OMEGA_VERIFY_SKIP_WORKSPACE_TESTS=1 pnpm verify$/m);
});

test("verify skips the root pnpm test, which the workspace-tests shards run once, with the machine-exec live proof required", () => {
  const scripts = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).scripts;
  // Locally `pnpm verify` still ends with `pnpm test`; with the flag set it stops after the typecheck.
  assert.ok(scripts.verify.endsWith(' && pnpm typecheck && if [ "${OMEGA_VERIFY_SKIP_WORKSPACE_TESTS:-}" = 1 ]; then echo \'pnpm verify: OMEGA_VERIFY_SKIP_WORKSPACE_TESTS=1, so pnpm test is skipped (CI runs it in the workspace-tests shards)\'; else pnpm test; fi'));
  assert.doesNotMatch(scripts.verify, /&& pnpm test(?:\s|$)/, "pnpm verify runs pnpm test only behind the flag");
  // No ci.yml step runs the root `pnpm test`, and only verify sets the skip flag.
  assert.equal(runLines(CI).filter((line) => /(^|\s)pnpm test(\s|$)/.test(line)).length, 0, "no ci.yml step runs the root pnpm test");
  assert.equal(CI.match(/OMEGA_VERIFY_SKIP_WORKSPACE_TESTS/g)?.length, 1, "only verify skips the workspace tests");
  // The shards are now the only run of the core machine-exec tests, so they carry the flag that makes a missing Docker fail.
  const shards = job("workspace-tests") ?? "";
  const step = shards.split(/^ {6}- /m).find((source) => source.includes('run: node scripts/workspace-tests.mjs --shard "$SHARD"')) ?? "";
  assert.match(step, /^ {10}OMEGA_MACHINE_EXEC_DOCKER_TEST: "1"$/m);
});

const DOCS_GATES = {
  verify: [
    "pnpm verify", "pnpm docs:check",
    "pnpm test:rsi-hardening", "pnpm test:rsi-g1", "node --test scripts/python-sdk-removed.test.mjs", "pnpm test:bench", "pnpm test:tui-harness",
    "pnpm test:dockerignore", "pnpm check:final50", "pnpm check:guide-examples", "pnpm check:rsi-firewall"
  ],
  "verify-examples": ["pnpm test:python-client", "pnpm test:sdk-examples", "pnpm docs:typecheck", "pnpm docs:mcp-test", "pnpm test:demos", "pnpm docs:generated-check"],
  "docs-cookbooks": ["pnpm docs:cookbooks", "pnpm docs:readme-examples", "pnpm docs:site-test", "pnpm test:python-fixtures"],
  "docs-snippets": ["pnpm docs:snippets"],
  "docs-examples": ["node scripts/docs/evidence/collect.mjs", "pnpm docs:site --evidence"],
  "docs-outputs-part": ["pnpm docs:outputs"]
};
/** The jobs that wait for the parts of another, by the names the merge rules know, and what each of them waits for. */
const DOCS_WAITERS = {
  "docs-examples": { needs: "docs-cookbooks, docs-snippets", passed: "success success" },
  "docs-outputs": { needs: "docs-outputs-part", passed: "success" }
};

function runLines(source) {
  return [...source.matchAll(/^ {8}run: (.+)$/gm)].map((match) => match[1]);
}

function hasCommand(line, command) {
  return line === command || line.startsWith(`${command} `) || line.endsWith(` ${command}`);
}

test("the prototype-pollution ratchet runs once, inside pnpm verify, and no CI step runs it again", () => {
  const verifyScript = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).scripts.verify;
  assert.equal(verifyScript.split(" && ").filter((part) => part === "pnpm check:no-proto-reads").length, 1, "pnpm verify runs pnpm check:no-proto-reads once");
  assert.equal(runLines(CI).filter((line) => line.includes("check:no-proto-reads") || line.includes("check-no-proto-reads")).length, 0, "no ci.yml step runs the ratchet beside pnpm verify");
  assert.ok(runLines(job("verify") ?? "").some((line) => hasCommand(line, "pnpm verify")), "the verify job runs pnpm verify");
});

test("the parallel jobs retain every docs and workspace gate exactly once", () => {
  for (const [name, commands] of Object.entries(DOCS_GATES)) {
    const source = job(name);
    assert.ok(source, `ci.yml has a ${name} job`);
    for (const command of commands) {
      assert.equal(runLines(CI).filter((line) => hasCommand(line, command)).length, 1, `${command} runs exactly once`);
      assert.ok(runLines(source).some((line) => hasCommand(line, command)), `${name} runs ${command}`);
    }
    // These are blocking jobs, independent but for the waiters; only evidence upload may be best effort.
    assert.doesNotMatch(source, name in DOCS_WAITERS ? /^ {4}continue-on-error:/m : /^ {4}(?:needs|if|continue-on-error):/m);
    const checks = source.split("      - name: Keep the docs test evidence of this run")[0];
    assert.doesNotMatch(checks, /^ {8}continue-on-error:/m);
  }
});

test("a docs job that waits for parts always runs, and its first step accepts nothing but success from each", () => {
  for (const [name, { needs, passed }] of Object.entries(DOCS_WAITERS)) {
    const source = job(name) ?? "";
    // Without always() a failed part skips the job, and a skipped check does not block a merge.
    assert.match(source, new RegExp(`^ {4}needs: \\[${needs}\\]\n {4}if: \\$\\{\\{ always\\(\\) \\}\\}$`, "m"));
    const [first] = source.split(/^ {6}- /m).slice(1);
    const command = /^ {8}run: (.+)$/m.exec(first)[1];
    const variable = /^ {10}(RESULTS?): (.+)$/m.exec(first);
    assert.equal(variable[2], needs.split(", ").map((part) => `\${{ needs.${part}.result }}`).join(" "));
    assert.doesNotMatch(first, /continue-on-error|^ {8}if:/m);
    const run = (value) => spawnSync("bash", ["-e", "-c", command], { env: { ...process.env, [variable[1]]: value } }).status;
    assert.equal(run(passed), 0);
    for (const other of ["failure", "cancelled", "skipped", ""]) {
      assert.notEqual(run(passed.replace("success", other)), 0, `${name} fails when a part is "${other}"`);
    }
  }
});

test("the docs matrices run every part their commands count", () => {
  for (const [name, command] of [["docs-snippets", "pnpm docs:snippets"], ["docs-outputs-part", "pnpm docs:outputs"]]) {
    const source = job(name) ?? "";
    assert.match(source, /^ {6}fail-fast: false$/m);
    const parts = /^ {8}part: \[(.+)\]$/m.exec(source)[1].split(", ").map(Number);
    const count = Number(/--shard "\$PART\/(\d+)"$/.exec(runLines(source).find((line) => hasCommand(line, command)))[1]);
    assert.deepEqual(parts, Array.from({ length: count }, (_, index) => index + 1));
  }
  const results = [...(job("docs-examples") ?? "").matchAll(/snippets-(\d+)\.json/g)].map((match) => Number(match[1]));
  assert.deepEqual(results, [1, 2, 3, 4, 5], "docs-examples reads the results of every part");
});

test("each parallel docs job installs and builds on the same Linux and Node toolchain", () => {
  for (const name of Object.keys(DOCS_GATES)) {
    const source = job(name) ?? "";
    assert.match(source, /^ {4}runs-on: ubuntu-24.04$/m);
    assert.match(source, new RegExp(`uses: ${pinned("actions/checkout")}\\n {8}with:\\n {10}persist-credentials: false`));
    assert.match(source, new RegExp(`uses: ${pinned("pnpm/action-setup")}\\n {8}with:\\n {10}version: 10\\.12\\.1`));
    assert.match(source, new RegExp(`uses: ${pinned("actions/setup-node")}\\n {8}with:\\n {10}` + CI_NODE_LINE + `\\n {10}cache: pnpm`));
    assert.match(source, /^ {8}run: pnpm install --frozen-lockfile$/m);
    if (name === "verify") continue;
    assert.match(source, /^ {4}timeout-minutes: (?:60|90)$/m);
    assert.match(source, /^ {10}fetch-depth: 0\b/m);
    assert.match(source, /^ {8}run: pnpm build$/m);
    if (name in DOCS_WAITERS) continue; // it runs no example
    assert.match(source, /playwright install --with-deps chromium/);
    assert.match(source, new RegExp(`uses: ${pinned("actions/setup-python")}`));
    assert.ok(source.indexOf("run: pnpm build") < source.indexOf(DOCS_GATES[name][0]));
  }
});

test("docs examples keep their ordered results, two snippet workers and evidence upload", () => {
  assert.ok(runLines(job("docs-cookbooks") ?? "").includes('pnpm docs:cookbooks --results "$RUNNER_TEMP/docs-results/cookbooks.json"'));
  assert.ok(runLines(job("docs-snippets") ?? "").includes('pnpm docs:snippets --results "$RUNNER_TEMP/docs-results/snippets-$PART.json" --jobs 2 --shard "$PART/5"'));
  for (const name of ["docs-cookbooks", "docs-snippets"]) {
    const keep = (job(name) ?? "").split("      - name: Keep the results for docs-examples\n")[1] ?? "";
    assert.match(keep, /^ {8}if: \$\{\{ always\(\) \}\}\n/);
    assert.match(keep, /if-no-files-found: error\n/, `${name} fails when it wrote no results`);
  }
  const examples = job("docs-examples") ?? "";
  const commands = [
    'node scripts/docs/evidence/collect.mjs --results "$RUNNER_TEMP/docs-results/cookbooks.json" --results "$RUNNER_TEMP/docs-results/snippets-1.json" --results "$RUNNER_TEMP/docs-results/snippets-2.json" --results "$RUNNER_TEMP/docs-results/snippets-3.json" --results "$RUNNER_TEMP/docs-results/snippets-4.json" --results "$RUNNER_TEMP/docs-results/snippets-5.json" --passed-step "check:guide-examples=docs/developer-guide/examples/run-all.mjs,docs/developer-guide/examples/0*.mjs" --out "$RUNNER_TEMP/docs-evidence.json"',
    'pnpm docs:site --evidence "$RUNNER_TEMP/docs-evidence.json"'
  ];
  let previous = -1;
  for (const command of commands) {
    const at = examples.indexOf(`run: ${command}\n`);
    assert.ok(at > previous, `${command} follows the preceding gate`);
    previous = at;
  }
  assert.match(examples, /name: Keep the docs test evidence of this run\n {8}if: \$\{\{ always\(\) \}\}/);
  const upload = examples.slice(examples.indexOf("      - name: Keep the docs test evidence of this run"));
  assert.match(upload, /^ {8}continue-on-error: true$/m);
  assert.match(upload, new RegExp(`uses: ${pinned("actions/upload-artifact")}`));
  assert.match(upload, /name: docs-evidence\n/);
  assert.match(upload, /\$\{\{ runner.temp \}\}\/docs-evidence.json\n/);
  assert.match(upload, /\$\{\{ runner.temp \}\}\/docs-results\/\n/);
  assert.match(upload, /if-no-files-found: ignore\n {10}retention-days: 30/);
});

test("docs examples reuse a private Node compile cache for repeated subprocesses", () => {
  for (const [name, command] of [["docs-cookbooks", "pnpm docs:cookbooks"], ["docs-snippets", "pnpm docs:snippets"]]) {
    const examples = job(name) ?? "";
    // The runner context is available in step env, but not job env.
    assert.doesNotMatch(examples, /^ {4}env:/m);
    const step = examples.split(/^ {6}- /m).find((source) => source.includes(`run: ${command} `)) ?? "";
    assert.match(step, /^ {8}env:\n {10}NODE_COMPILE_CACHE: \$\{\{ runner\.temp \}\}\/omega-node-compile-cache$/m);
  }
});

/** The steps of one job's text, each from its `      - ` line to the next. */
function steps(source) {
  return source.split(/^ {6}- /m).slice(1);
}

const BUNDLE_STEPS = [
  "pnpm install --frozen-lockfile",
  "pnpm --filter '@omega/cli...' --sort build",
  "node packages/cli/scripts/bundle.mjs",
  'node scripts/release/installer-update-proof.mjs --bundle packages/cli/dist-bundle --work "$RUNNER_TEMP/installer-proof" --receipt "$RUNNER_TEMP/installer-update-proof.json"'
];

test("cli-bundle-update stays both a required check in .github/workflow-policy.json and a job in ci.yml", () => {
  // workflow-policy's own test pairs each pull request job with its requiredChecks entry, so it passes when both are gone.
  assert.ok((POLICY.requiredChecks?.["ci.yml"] ?? []).includes("cli-bundle-update"), ".github/workflow-policy.json requiredChecks lists ci.yml's cli-bundle-update");
  const bundle = job("cli-bundle-update");
  assert.ok(bundle, "ci.yml has the cli-bundle-update job");
  assert.doesNotMatch(bundle, /^ {4}(?:name|needs|if|continue-on-error):/m, "a blocking job that is never skipped, its check named by its id");
  assert.match(bundle, /^ {4}runs-on: ubuntu-24.04$/m);
});

test("cli-bundle-update builds install.sh's bundle and runs its real update proof unless its scope step says false", () => {
  const bundle = job("cli-bundle-update") ?? "";
  const runs = runLines(bundle);
  const order = ['node scripts/ci/cli-bundle-update-scope.mjs >> "$GITHUB_OUTPUT"', ...BUNDLE_STEPS].map((command) => runs.indexOf(command));
  assert.ok(order[0] >= 0 && order.every((index, i) => i === 0 || index > order[i - 1]), "the scope step, install, the CLI closure, bundle.mjs, then the proof");
  for (const command of BUNDLE_STEPS) {
    const step = steps(bundle).find((text) => text.includes(`run: ${command}\n`)) ?? "";
    // != 'false', not == 'true': a scope step that printed nothing still builds and proves the bundle.
    assert.match(step, /^ {8}if: steps\.scope\.outputs\.run != 'false'$/m, `${command} runs unless the scope step said false`);
    assert.doesNotMatch(step, /continue-on-error/, `${command} gates the job`);
  }
  const scope = steps(bundle).find((text) => text.includes("cli-bundle-update-scope.mjs")) ?? "";
  assert.match(scope, /^ {8}id: scope$/m);
  assert.doesNotMatch(scope, /^ {8}(?:if|continue-on-error):/m, "the scope step always runs, and its failure fails the job");
  assert.match(scope, /^ {10}BUNDLE_EVENT: \$\{\{ github\.event_name \}\}$/m);
  assert.match(scope, /^ {10}BUNDLE_BASE: \$\{\{ github\.event\.pull_request\.base\.sha \|\| github\.event\.merge_group\.base_sha \}\}$/m);
  assert.match(bundle, /^ {10}fetch-depth: 0\b/m, "the scope step can reach the base commit");
  assert.doesNotMatch(job("studio-e2e") ?? "", /bundle\.mjs|installer-update-proof/, "the bundle is no longer built inside studio-e2e");
});

test("cli-bundle-update enforces the blocking per-starter release gate before check-docker-residue", () => {
  const bundle = job("cli-bundle-update") ?? "";
  const step = steps(bundle).find((text) => text.includes("scripts/release/starter-release-gate.mjs")) ?? "";
  assert.ok(step, "cli-bundle-update runs scripts/release/starter-release-gate.mjs");
  assert.doesNotMatch(step, /continue-on-error/, "starter release gate blocks the job");
  const gateIdx = step.indexOf("scripts/release/starter-release-gate.mjs");
  const residueIdx = step.indexOf("scripts/check-docker-residue.mjs --ci");
  assert.ok(residueIdx > gateIdx, "check-docker-residue.mjs --ci runs after the starter release gate");
});

test("the cli-bundle-update scope runs on every push and manual run, and on a change to what the bundle is built from; it runs when the change cannot be listed", async () => {
  // Imported here, so that only the scope tests fail where the script does not exist.
  const { BUNDLE_PATHS, scopeDecision } = await import("./ci/cli-bundle-update-scope.mjs");
  const base = "b".repeat(40);
  const pr = (changed) => scopeDecision({ event: "pull_request", base, changed });
  assert.deepEqual(scopeDecision({ event: "push", base: "", changed: [] }), { run: true, reason: "every push run builds install.sh's bundle and proves its update and rollback" });
  assert.deepEqual(scopeDecision({ event: "workflow_dispatch", base: "", changed: [] }), { run: true, reason: "every workflow_dispatch run builds install.sh's bundle and proves its update and rollback" });
  const touching = [
    "packages/cli/src/update/bundle-rollback.ts", "packages/cli/scripts/bundle.mjs", "packages/cli/scripts/apply-bundle-swap.sh", "packages/studio/src/module-scope.ts",
    "packages/studio/src/index.ts", "packages/core/src/index.ts", "packages/memory/package.json", "packages/studio-ui/src/main.tsx",
    "install.sh", "scripts/install-remote.sh", "scripts/release/load-sites.mjs", "scripts/release/installer-update-proof.mjs", "scripts/ci/cli-bundle-update-scope.mjs",
    ".github/workflows/ci.yml", ".github/workflows/release.yml", ".github/workflows/publish.yml"
  ];
  for (const file of touching) {
    assert.equal(pr(["docs/public-docs/help/upgrading.md", file]).run, true, file);
    assert.equal(scopeDecision({ event: "merge_group", base, changed: [file] }).run, true, `${file} in a merge group`);
  }
  // computer-use-provider is in the workspace but only a devDependency of the closure, so the bundle never inlines it.
  for (const file of ["docs/public-docs/help/upgrading.md", "packages/cli-extra/a.ts", "packages/clix", "packages/core-extra/a.ts", "packages/computer-use-provider/src/index.ts", "install.sh.orig", "scripts/release-notes.md", ".github/workflows/docs-links.yml"]) {
    assert.equal(pr([file]).run, false, file);
  }
  assert.deepEqual(pr(["docs/a.md"]), { run: false, reason: `this change touches none of ${BUNDLE_PATHS.join(", ")}, so this job has nothing to build or prove` });
  assert.deepEqual(pr(["packages/cli/a.ts", "install.sh", "docs/b.md", "scripts/release/c.mjs", ".github/workflows/ci.yml"]), {
    run: true,
    reason: "this change touches packages/cli/a.ts, install.sh, scripts/release/c.mjs and 1 more, so the bundle is built and proved"
  });
  assert.deepEqual(scopeDecision({ event: "merge_group", base: "", changed: [] }), { run: true, reason: "the merge_group event names no base commit, so its change cannot be listed and the bundle is built and proved" });
  assert.deepEqual(pr(new Error("fatal: bad object bbbb\nmore")), { run: true, reason: `git could not list the change against ${base} (fatal: bad object bbbb), so the bundle is built and proved` });
  assert.deepEqual(scopeDecision({ event: "schedule", base: "", changed: [] }), { run: true, reason: "schedule is not a pull request or a merge group, so the bundle is built and proved" });
});

/**
 * Workspace packages whose build script copies another workspace package's built dist/ into its own, as
 * { copier: [copied, ...] }. The copied bytes ship wherever the copier does, so the closure below follows the edge
 * even when the copied package is only a devDependency of the copier. The test after the closure checks each edge
 * against the copier's build script, so an entry cannot outlive its copy.
 */
const BUILD_COPIES = Object.freeze({ "@omega/studio-adapter-bridge": Object.freeze(["@omega/bridge-runtime-node"]) });

/** Each workspace package.json under packages/, by package name: { dir (with a trailing slash), manifest }. */
function workspacePackages() {
  const globs = readFileSync(join(ROOT, "pnpm-workspace.yaml"), "utf8").split("\n").filter((line) => /^\s+-\s/.test(line)).map((line) => line.replace(/^\s+-\s+/, "").replace(/^["']|["']$/g, ""));
  assert.deepEqual(globs, ["packages/*"], "pnpm-workspace.yaml lists only packages/*; read any new workspace location here too");
  const byName = new Map();
  for (const dir of readdirSync(join(ROOT, "packages"))) {
    const file = join(ROOT, "packages", dir, "package.json");
    if (!existsSync(file)) continue;
    const manifest = JSON.parse(readFileSync(file, "utf8"));
    byName.set(manifest.name, { dir: `packages/${dir}/`, manifest });
  }
  return byName;
}

/**
 * The package directories (with a trailing slash) of the workspace packages install.sh's bundle inlines, read from
 * the package.json files: @omega/cli and every workspace package its run-time dependencies reach (dependencies,
 * optionalDependencies and peerDependencies, transitively), plus each package a reached package's build copies in
 * (BUILD_COPIES). Any other devDependency is a build or test tool the bundled code does not import. bundle.mjs lists
 * what it inlined in packages/cli/dist-bundle/bundle-inputs.json.
 */
function bundleClosure() {
  const byName = workspacePackages();
  const reached = new Set();
  const queue = ["@omega/cli"];
  while (queue.length > 0) {
    const name = queue.shift();
    if (reached.has(name)) continue;
    reached.add(name);
    const { manifest } = byName.get(name);
    for (const field of ["dependencies", "optionalDependencies", "peerDependencies"]) {
      for (const dependency of Object.keys(manifest[field] ?? {})) if (byName.has(dependency)) queue.push(dependency);
    }
    queue.push(...(BUILD_COPIES[name] ?? []));
  }
  return [...reached].map((name) => byName.get(name).dir).sort();
}

test("each build-time copy the bundle closure follows is made by the copier's build script", () => {
  const byName = workspacePackages();
  for (const [copier, copied] of Object.entries(BUILD_COPIES)) {
    assert.ok(byName.has(copier), `${copier} is a workspace package`);
    const { manifest } = byName.get(copier);
    const build = manifest.scripts?.build ?? "";
    for (const name of copied) {
      assert.ok(byName.has(name), `${name} is a workspace package`);
      const from = `../${byName.get(name).dir.slice("packages/".length)}dist`;
      assert.ok(build.includes(`'${from}'`) || build.includes(`"${from}"`), `${copier}'s build copies ${from}`);
      assert.ok(name in (manifest.devDependencies ?? {}) || name in (manifest.dependencies ?? {}), `${copier} declares ${name}, so pnpm builds it first`);
    }
  }
});

test("the cli-bundle-update scope lists every workspace package install.sh's bundle inlines, and no other", async () => {
  const { BUNDLE_PATHS } = await import("./ci/cli-bundle-update-scope.mjs");
  const closure = bundleClosure();
  assert.ok(closure.includes("packages/cli/") && closure.includes("packages/studio/") && closure.includes("packages/core/"), `the closure holds the CLI, the resolver's package and core: ${closure.join(", ")}`);
  const listed = BUNDLE_PATHS.filter((rule) => rule.startsWith("packages/"));
  assert.equal(new Set(listed).size, listed.length, "no package directory is listed twice");
  assert.deepEqual([...listed].sort(), closure, "BUNDLE_PATHS names each package directory of the bundle's closure and nothing else under packages/");
});

test("the cli-bundle-update scope script lists the change against its base with git, a rename out of the CLI included", async () => {
  const { BUNDLE_PATHS } = await import("./ci/cli-bundle-update-scope.mjs");
  const dir = mkdtempSync(join(tmpdir(), "cli-bundle-scope-"));
  const env = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_GLOBAL: join(dir, ".gitconfig"), GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { cwd: dir, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const summary = join(dir, "summary.md");
  const scope = (event, base) => spawnSync(process.execPath, [join(ROOT, "scripts/ci/cli-bundle-update-scope.mjs")], { cwd: dir, encoding: "utf8", env: { ...env, BUNDLE_EVENT: event, BUNDLE_BASE: base, GITHUB_STEP_SUMMARY: summary } });
  try {
    git("init", "-q");
    mkdirSync(join(dir, "packages", "cli"), { recursive: true });
    writeFileSync(join(dir, "packages", "cli", "a.ts"), "export {};\n");
    writeFileSync(join(dir, "README.md"), "one\n");
    git("add", "-A");
    git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");
    writeFileSync(join(dir, "README.md"), "two\n");
    git("commit", "-qam", "docs only");
    const docs = scope("pull_request", base);
    assert.equal(docs.status, 0, docs.stderr);
    assert.equal(docs.stdout, "run=false\n");
    assert.equal(docs.stderr, `cli-bundle-update: skip: this change touches none of ${BUNDLE_PATHS.join(", ")}, so this job has nothing to build or prove\n`);
    assert.equal(readFileSync(summary, "utf8"), docs.stderr, "the reason is in the job's summary");
    mkdirSync(join(dir, "other"));
    git("mv", "packages/cli/a.ts", "other/a.ts");
    git("commit", "-qm", "move out of the CLI");
    const moved = scope("merge_group", base);
    assert.equal(moved.stdout, "run=true\n");
    assert.match(moved.stderr, /^cli-bundle-update: run: this change touches packages\/cli\/a\.ts, so the bundle is built and proved$/m);
    const gone = scope("pull_request", "0".repeat(40));
    assert.equal(gone.status, 0);
    assert.equal(gone.stdout, "run=true\n");
    assert.match(gone.stderr, /^cli-bundle-update: run: git could not list the change against 0{40} \(fatal: .+\), so the bundle is built and proved$/m);
    assert.equal(scope("push", "").stdout, "run=true\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("verify retains the live container gate between the Docker residue checks", () => {
  const verify = job("verify") ?? "";
  const baseline = verify.indexOf("name: Assert clean Docker residue baseline");
  const live = verify.indexOf("name: Run the live container sandbox tests in real containers");
  const residue = verify.indexOf("name: Check for leaked managed Docker resources");
  assert.ok(baseline >= 0 && baseline < live && live < residue);
  assert.equal(verify.match(/run: node scripts\/check-docker-residue.mjs --ci/g)?.length, 2);
  assert.match(verify, /OMEGA_REQUIRE_LIVE_CONTAINER_TESTS: "1"/);
  assert.match(verify, /name: Check for leaked managed Docker resources\n {8}if: \$\{\{ always\(\) \}\}/);
});

test("verify checks the RSI source-path firewall after the workspace build", () => {
  // The constitution-gate selftest the firewall check runs starts rsi/runtime/rsi-git-matrix.mjs, which freezes the
  // built-in prototypes from the built @omega/core before it reads its command and refuses to start without it.
  const verify = job("verify") ?? "";
  const build = verify.indexOf("run: OMEGA_VERIFY_SKIP_WORKSPACE_TESTS=1 pnpm verify");
  const firewall = verify.indexOf("run: node scripts/check-node-floor.mjs 22.15.0 && pnpm check:rsi-firewall");
  assert.ok(build >= 0 && firewall > build, "pnpm check:rsi-firewall runs after pnpm verify, which builds @omega/core");
});

test("the hub job checks every entry with no secrets, after a build, against the pull request base", () => {
  const hub = job("hub");
  assert.ok(hub, "ci.yml has a hub job");
  assert.match(hub, /^ {4}runs-on: ubuntu-24.04$/m);
  assert.match(hub, /^ {10}fetch-depth: 0\b/m);
  assert.match(hub, new RegExp(`uses: ${pinned("actions/setup-node")}\\n {8}with:\\n {10}` + CI_NODE_LINE + `\\n {10}cache: pnpm`));
  assert.doesNotMatch(hub, /secrets\./, "entry code from pull requests runs here: no secrets");
  assert.doesNotMatch(hub, /^ {4}(?:needs|if|continue-on-error):/m);
  const runs = runLines(hub);
  const at = (command) => runs.findIndex((line) => line.includes(command));
  for (const command of ["pnpm install --frozen-lockfile", "pnpm build", "pnpm --filter @omega/hub test", "pnpm exec tsc -p hub/tsconfig.json --noEmit", "hub check --all", "hub index --out"]) {
    assert.ok(at(command) >= 0 || hub.includes(command), `the hub job runs ${command}`);
  }
  assert.ok(at("pnpm build") < at("hub check --all"), "the CLI is built before it checks the entries");
  assert.match(hub, /hub check --all --jobs 2 --base "\$\{HUB_BASE_REF:\+origin\/\$HUB_BASE_REF\}" --pr-author "\$HUB_PR_AUTHOR" --pr-labels "\$HUB_PR_LABELS"/);
  assert.doesNotMatch(CI, /gallery\.mjs/, "the retired gallery step is gone");
});

test("the Discussions workflow has only the token it needs and runs the tested script", () => {
  const workflow = readFileSync(join(ROOT, ".github/workflows/hub-discussions.yml"), "utf8");
  assert.match(workflow, /^permissions: \{\}/m, "the workflow-level token has no scope");
  assert.match(workflow, /^ {4}permissions:\n {6}contents: read\n {6}discussions: write\b/m, "the job holds only what it needs");
  assert.doesNotMatch(workflow, /secrets\.(?!GITHUB_TOKEN)/, "no secret beyond GITHUB_TOKEN");
  assert.match(workflow, /branches: \[dev\]/);
  assert.match(workflow, /node scripts\/hub\/ensure-discussions\.mjs/);
});

