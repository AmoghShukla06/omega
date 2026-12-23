// ci.yml's workspace-tests job runs every workspace package's tests, in the shards scripts/workspace-tests.mjs names, as an
// independent blocking job (no `needs`, no `if`, so a red check earlier in verify cannot hide a failing test) and
// enforces the quarantine list in CI by running --quarantined --shard "$SHARD" --fail-on-pass.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  SHARDS,
  commandArgs,
  findUnexpectedPasses,
  parseArgs,
  partitionEnforcedEntries,
  quarantineChecks,
  testArgs,
  testedPackages,
} from "./workspace-tests.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CI = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8");
const POLICY = JSON.parse(readFileSync(join(ROOT, ".github/workflow-policy.json"), "utf8"));

/** The text of one top-level job: from `  <name>:` to the next two-space-indented key or the end. */
function job(name) {
  const lines = CI.split("\n");
  const start = lines.findIndex((line) => line === `  ${name}:`);
  if (start === -1) return undefined;
  const end = lines.findIndex((line, index) => index > start && /^ {2}\S/.test(line));
  return lines.slice(start, end === -1 ? undefined : end).join("\n");
}

const readScripts = (path) =>
  JSON.parse(readFileSync(join(ROOT, path, "package.json"), "utf8")).scripts;

/** Why the commands named `name` do not together run each of its tests once; empty when they do. */
function gaps(name, commands) {
  const problems = [];
  const groups = new Map();
  for (const { script = "test", args = [] } of commands) {
    const shard = args.find((arg) => arg.startsWith("--shard="))?.slice("--shard=".length) ?? "1/1";
    const rest = args.filter((arg) => !arg.startsWith("--shard=")).join(" ");
    const key = `${script} ${rest}`.trim();
    groups.set(key, [...(groups.get(key) ?? []), shard]);
  }
  for (const [key, shards] of groups) {
    const count = Number(shards[0].split("/")[1]);
    const every = Array.from({ length: count }, (_, index) => `${index + 1}/${count}`);
    if ([...shards].sort().join() !== every.sort().join())
      problems.push(`${name}: ${key} runs ${shards}`);
  }
  // The groups a package may be cut into; anything else is its whole test script, once.
  const whole = {
    cli: ["test:hub-serial", "test:launcher-proxy", "test:parallel", "test:tui-serial"],
    studio: ["test --project studio", "test --project studio-serial"],
  };
  if ([...groups.keys()].sort().join() !== (whole[name] ?? ["test"]).join()) {
    problems.push(`${name}: runs ${[...groups.keys()].sort()}`);
  }
  return problems;
}

test("the shards together run every test of every package once", () => {
  const byName = new Map();
  for (const command of Object.values(SHARDS).flat())
    byName.set(command.name, [...(byName.get(command.name) ?? []), command]);
  assert.deepEqual(
    [...byName.keys()].sort(),
    testedPackages(),
    "each tested package, and only those",
  );
  assert.deepEqual(
    [...byName].flatMap(([name, commands]) => gaps(name, commands)),
    [],
  );
  // The check itself sees a missing part, a part that runs twice and a missing group.
  assert.equal(gaps("core", [{ args: ["--shard=1/2"] }]).length, 1);
  assert.equal(gaps("core", [{ args: ["--shard=1/2"] }, { args: ["--shard=1/2"] }]).length, 1);
  assert.equal(gaps("studio", [{ args: ["--project", "studio"] }]).length, 1);
});

test("the CLI's groups are its whole test script, and each file test:parallel leaves out runs in a serial group", () => {
  const scripts = readScripts("packages/cli");
  assert.equal(
    scripts.test,
    "pnpm test:launcher-proxy && pnpm --filter @omega/core build && pnpm test:parallel && pnpm test:tui-serial && pnpm test:hub-serial",
  );
  const excluded = [...scripts["test:parallel"].matchAll(/--exclude (src\/\S+)/g)].map(
    (match) => match[1],
  );
  const serial = `${scripts["test:tui-serial"]} ${scripts["test:hub-serial"]}`.match(/src\/\S+/g);
  assert.ok(excluded.length > 0);
  assert.deepEqual(serial.sort(), excluded.sort());
});

test("studio has the two vitest projects its commands name, and no third", () => {
  const config = readFileSync(join(ROOT, "packages/studio/vitest.config.ts"), "utf8");
  const names = [...config.matchAll(/\bname: "([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(names.sort(), ["studio", "studio-serial"]);
});

test("each package's quarantine is checked once, by the last shard that runs it", () => {
  const checked = Object.keys(SHARDS).flatMap((shard) => quarantineChecks(shard));
  assert.deepEqual(checked.sort(), testedPackages());
  assert.deepEqual(quarantineChecks("cli-1"), []);
  assert.ok(quarantineChecks("cli-serial").includes("cli"));
});

test("a part passes its script and its share of the files to pnpm", () => {
  assert.deepEqual(commandArgs(SHARDS["core-2"][0]), [
    "--filter",
    "./packages/core",
    "test",
    "--exclude",
    "**/*.live.test.ts",
    "--shard=2/3",
  ]);
  assert.deepEqual(commandArgs(SHARDS["cli-6"][0]), [
    "--filter",
    "./packages/cli",
    "test:parallel",
    "--shard=6/6",
  ]);
});

test("the shards pass the same arguments as the root pnpm test", () => {
  const rootTest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).scripts.test;
  assert.match(
    rootTest,
    /--filter=!@omega\/cli --filter=!@omega\/hub -r --sort --no-bail test --exclude '\*\*\/\*\.live\.test\.ts'/,
  );
  assert.deepEqual(testArgs("core"), ["--exclude", "**/*.live.test.ts"]);
  assert.deepEqual(testArgs("cli"), []);
  assert.deepEqual(testArgs("hub"), []);
});

test("ci.yml runs each shard and enforces quarantine --fail-on-pass in workspace-tests", () => {
  const source = job("workspace-tests");
  assert.ok(source, "ci.yml has a workspace-tests job");
  assert.doesNotMatch(source, /^ {4}(?:needs|if|continue-on-error):/m);
  assert.match(source, /^ {4}runs-on: ubuntu-24.04$/m);
  assert.match(source, /^ {6}fail-fast: false$/m);
  const matrix = /^ {8}shard:\n((?: {10}- .+\n)+)/m.exec(source);
  assert.ok(matrix, "the job has a shard matrix");
  assert.deepEqual(
    matrix[1]
      .trim()
      .split("\n")
      .map((line) => line.trim().slice(2)),
    Object.keys(SHARDS),
  );
  assert.match(source, /^ {8}run: pnpm install --frozen-lockfile$/m);
  assert.match(source, /^ {8}run: pnpm build$/m);
  assert.match(source, /playwright install --with-deps chromium/);
  assert.match(source, /setup-venvs\.sh "\$RUNNER_TEMP\/python-fixtures" asgi asgi-nouvicorn/);
  assert.match(
    source,
    /^ {10}SHARD: \$\{\{ matrix\.shard \}\}\n {8}run: node scripts\/workspace-tests\.mjs --shard "\$SHARD"$/m,
  );
  assert.match(
    source,
    /^ {10}SHARD: \$\{\{ matrix\.shard \}\}\n {8}run: node scripts\/workspace-tests\.mjs --quarantined --shard "\$SHARD" --fail-on-pass$/m,
  );
  assert.ok(
    source.indexOf("run: pnpm build") < source.indexOf("run: node scripts/workspace-tests.mjs"),
  );
  assert.ok(
    source.indexOf('--shard "$SHARD"') <
      source.indexOf('--quarantined --shard "$SHARD" --fail-on-pass'),
  );
  assert.ok(
    POLICY.requiredChecks["ci.yml"].includes("workspace-tests"),
    "workspace-tests is a required check",
  );
});

test("pnpm test:quarantined runs the quarantined files", () => {
  const scripts = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).scripts;
  assert.equal(scripts["test:quarantined"], "node scripts/workspace-tests.mjs --quarantined");
});

test("parseArgs parses shard, quarantined, fail-on-pass, list, and invalid arguments", () => {
  assert.deepEqual(parseArgs(["--shard", "core"]), {
    mode: "shard",
    shard: "core",
    failOnPass: false,
  });
  assert.deepEqual(parseArgs(["--quarantined", "--shard", "cli", "--fail-on-pass"]), {
    mode: "quarantined",
    shard: "cli",
    failOnPass: true,
  });
  assert.deepEqual(parseArgs(["--list"]), { mode: "list", shard: null, failOnPass: false });
  assert.equal(parseArgs(["--bogus"]).mode, "invalid");
});

test("findUnexpectedPasses flags passing whole files, all-skipped whole files, passing listed tests, and missing entries", () => {
  const entries = [
    { package: "packages/core", file: "src/still-failing.test.ts" },
    { package: "packages/core", file: "src/now-passing.test.ts" },
    { package: "packages/core", file: "src/all-skipped.test.ts" },
    {
      package: "packages/core",
      file: "src/partial.test.ts",
      tests: ["suite failing-test", "suite now-passing-test", "suite vanished-test"],
    },
    { package: "packages/core", file: "src/absent.test.ts" },
  ];
  const report = {
    testResults: [
      {
        name: resolve(ROOT, "packages/core/src/still-failing.test.ts"),
        status: "failed",
        assertionResults: [{ fullName: "x", status: "failed" }],
      },
      {
        name: resolve(ROOT, "packages/core/src/now-passing.test.ts"),
        status: "passed",
        assertionResults: [{ fullName: "a", status: "passed" }],
      },
      {
        name: resolve(ROOT, "packages/core/src/all-skipped.test.ts"),
        status: "passed",
        assertionResults: [{ fullName: "s", status: "skipped" }],
      },
      {
        name: resolve(ROOT, "packages/core/src/partial.test.ts"),
        status: "failed",
        assertionResults: [
          { fullName: "suite failing-test", status: "failed" },
          { fullName: "suite now-passing-test", status: "passed" },
        ],
      },
    ],
  };
  assert.deepEqual(findUnexpectedPasses(entries, report, ROOT), [
    "packages/core/src/now-passing.test.ts (1 passing tests)",
    "packages/core/src/all-skipped.test.ts (1 passing tests)",
    "packages/core/src/partial.test.ts > suite now-passing-test",
    "packages/core/src/partial.test.ts > suite vanished-test: test name missing from report",
    "packages/core/src/absent.test.ts: missing from Vitest JSON report",
  ]);
});

test("partitionEnforcedEntries and findUnexpectedPasses exempt flaky entries from --fail-on-pass", () => {
  const entries = [
    { package: "packages/studio", file: "src/still-failing.test.ts" },
    { package: "packages/studio", file: "src/now-passing.test.ts" },
    {
      package: "packages/studio",
      file: "src/intermittent-file.test.ts",
      environments: ["github-actions"],
      flaky: true,
    },
    {
      package: "packages/studio",
      file: "src/intermittent-test.test.ts",
      tests: ["C-FD intermittent case"],
      environments: ["github-actions"],
      flaky: true,
    },
    {
      package: "packages/studio",
      file: "src/intermittent-excluded.test.ts",
      flaky: true,
    },
  ];
  const { enforced, flaky } = partitionEnforcedEntries(entries);
  assert.deepEqual(
    enforced.map((entry) => entry.file),
    ["src/still-failing.test.ts", "src/now-passing.test.ts"],
  );
  assert.deepEqual(
    flaky.map((entry) => entry.file),
    [
      "src/intermittent-file.test.ts",
      "src/intermittent-test.test.ts",
      "src/intermittent-excluded.test.ts",
    ],
  );
  const report = {
    testResults: [
      {
        name: resolve(ROOT, "packages/studio/src/still-failing.test.ts"),
        status: "failed",
        assertionResults: [{ fullName: "x", status: "failed" }],
      },
      {
        name: resolve(ROOT, "packages/studio/src/now-passing.test.ts"),
        status: "passed",
        assertionResults: [{ fullName: "a", status: "passed" }],
      },
      {
        name: resolve(ROOT, "packages/studio/src/intermittent-file.test.ts"),
        status: "passed",
        assertionResults: [{ fullName: "b", status: "passed" }],
      },
      {
        name: resolve(ROOT, "packages/studio/src/intermittent-test.test.ts"),
        status: "passed",
        assertionResults: [{ fullName: "C-FD intermittent case", status: "passed" }],
      },
    ],
  };
  assert.deepEqual(findUnexpectedPasses(entries, report, ROOT), [
    "packages/studio/src/now-passing.test.ts (1 passing tests)",
  ]);
});
