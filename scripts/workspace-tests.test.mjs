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
  findUnexpectedPasses,
  parseArgs,
  partitionEnforcedEntries,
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

test("every package with a test script is in exactly one shard", () => {
  const sharded = Object.values(SHARDS).flat();
  assert.deepEqual(
    [...sharded].sort(),
    testedPackages(),
    "the shards list each tested package, and only those",
  );
  assert.equal(new Set(sharded).size, sharded.length, "no package is in two shards");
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
  const matrix = /^ {8}shard: \[(.+)\]$/m.exec(source);
  assert.ok(matrix, "the job has a shard matrix");
  assert.deepEqual(
    matrix[1].split(",").map((name) => name.trim()),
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
