// The workspace test quarantine (test/quarantine.json, scripts/lib/test-quarantine.mjs): every entry names a test file
// that exists, a reason, a named owner, a reviewBy expiry date and the issue that tracks its fix; the count is pinned
// under CODEOWNERS and capped by maxEntries; each package with an entry applies the list in its vitest config; and the
// config wrapper skips the files/tests by default and runs only them under OMEGA_TEST_QUARANTINED=only.
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import {
  QUARANTINE_EXCLUDE_ENV,
  QUARANTINE_PATH,
  QUARANTINE_SETUP_PATH,
  REPO_ROOT,
  isEntryActive,
  quarantinedGlobs,
  readQuarantine,
  testDir,
  withQuarantine,
} from "./lib/test-quarantine.mjs";

const MAX_QUARANTINE_ENTRIES = 235;
const MAX_REVIEW_WINDOW_DAYS = 366;
const entries = readQuarantine();
const ISSUE = /^https:\/\/github\.com\/future-agi\/omega\/issues\/\d+$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const OPTIONAL_KEYS = new Set(["platforms", "tests", "environments", "flaky"]);
const ENVIRONMENTS = new Set(["github-actions"]);
const PLATFORMS = new Set([
  "aix",
  "android",
  "darwin",
  "freebsd",
  "haiku",
  "linux",
  "openbsd",
  "sunos",
  "win32",
  "cygwin",
  "netbsd",
]);

function parseUtcDate(value) {
  if (typeof value !== "string" || !ISO_DATE.test(value)) return null;
  const parsed = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) return null;
  return parsed;
}

test("test/quarantine.json holds an array of entries capped by a pinned maxEntries ratchet", () => {
  const data = JSON.parse(readFileSync(QUARANTINE_PATH, "utf8"));
  assert.ok(Array.isArray(data.entries), "entries is an array");
  assert.ok(
    Number.isInteger(data.maxEntries) && data.maxEntries > 0,
    "maxEntries is a positive integer ratchet",
  );
  assert.ok(
    data.maxEntries <= MAX_QUARANTINE_ENTRIES,
    `maxEntries (${data.maxEntries}) cannot exceed MAX_QUARANTINE_ENTRIES (${MAX_QUARANTINE_ENTRIES}) without explicit review`,
  );
  assert.ok(
    data.entries.length <= data.maxEntries,
    `entries (${data.entries.length}) exceeds maxEntries (${data.maxEntries})`,
  );
});

test(".github/CODEOWNERS guards test/quarantine.json and the quarantine enforcement scripts", () => {
  const codeownersPath = join(REPO_ROOT, ".github", "CODEOWNERS");
  assert.ok(existsSync(codeownersPath), ".github/CODEOWNERS exists");
  const source = readFileSync(codeownersPath, "utf8");
  for (const guarded of [
    "/test/quarantine.json",
    "/scripts/check-test-quarantine.test.mjs",
    "/scripts/lib/test-quarantine.mjs",
    "/scripts/lib/vitest-quarantine-setup.mjs",
    "/scripts/workspace-tests.mjs",
  ]) {
    const line = source
      .split("\n")
      .find((item) => !item.trim().startsWith("#") && item.trim().startsWith(`${guarded} `));
    assert.ok(line, `.github/CODEOWNERS covers ${guarded}`);
    assert.match(line, /@[A-Za-z0-9_-]+/, `${guarded} has at least one CODEOWNER handle`);
  }
});

test("each quarantined entry exists, names a valid owner, unexpired reviewBy, and optional tests/platforms/environments", () => {
  const seen = new Set();
  const now = new Date();
  const todayUtcMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const maxFutureMs = todayUtcMs + MAX_REVIEW_WINDOW_DAYS * 86_400_000;
  for (const entry of entries) {
    const where = `${entry.package}/${entry.file}`;
    const keys = Object.keys(entry)
      .filter((key) => !OPTIONAL_KEYS.has(key))
      .sort();
    assert.deepEqual(
      keys,
      ["file", "issue", "owner", "package", "reason", "reviewBy"],
      `${where}: package, file, reason, owner, issue, reviewBy`,
    );
    if (entry.platforms !== undefined) {
      assert.ok(
        Array.isArray(entry.platforms) && entry.platforms.length > 0,
        `${where}: platforms is a non-empty list`,
      );
      for (const platform of entry.platforms)
        assert.ok(PLATFORMS.has(platform), `${where}: ${platform} is a process.platform value`);
    }
    if (entry.environments !== undefined) {
      assert.ok(
        Array.isArray(entry.environments) && entry.environments.length > 0,
        `${where}: environments is a non-empty list`,
      );
      for (const envName of entry.environments)
        assert.ok(ENVIRONMENTS.has(envName), `${where}: ${envName} is a supported environment`);
    }
    if (entry.flaky !== undefined) {
      assert.equal(entry.flaky, true, `${where}: flaky must be true when set`);
    }
    if (entry.tests !== undefined) {
      assert.ok(
        Array.isArray(entry.tests) && entry.tests.length > 0,
        `${where}: tests is a non-empty list when set`,
      );
      const uniqueTests = new Set();
      for (const testName of entry.tests) {
        assert.ok(
          typeof testName === "string" && testName.trim() !== "",
          `${where}: every listed test name is a non-empty string`,
        );
        assert.ok(!uniqueTests.has(testName), `${where}: duplicate test name ${testName}`);
        uniqueTests.add(testName);
      }
    }
    const reviewDate = parseUtcDate(entry.reviewBy);
    assert.ok(
      reviewDate !== null,
      `${where}: reviewBy (${entry.reviewBy}) is a valid YYYY-MM-DD date`,
    );
    assert.ok(
      reviewDate.getTime() >= todayUtcMs,
      `${where}: reviewBy (${entry.reviewBy}) is expired; re-verify or renew it`,
    );
    assert.ok(
      reviewDate.getTime() <= maxFutureMs,
      `${where}: reviewBy (${entry.reviewBy}) exceeds ${MAX_REVIEW_WINDOW_DAYS} days`,
    );
    assert.ok(
      existsSync(join(REPO_ROOT, entry.package, "package.json")),
      `${entry.package} is a workspace package`,
    );
    assert.match(entry.file, /\.test\.[cm]?[jt]sx?$/, `${where} is a test file`);
    assert.ok(existsSync(join(REPO_ROOT, entry.package, entry.file)), `${where} exists`);
    assert.ok(
      typeof entry.reason === "string" && entry.reason.trim().length >= 10,
      `${where} says why it is quarantined`,
    );
    assert.ok(
      typeof entry.owner === "string" &&
        entry.owner.trim() !== "" &&
        entry.owner.trim().toLowerCase() !== "omega maintainers",
      `${where} names a concrete owner handle`,
    );
    assert.ok(!seen.has(where), `${where} is listed once`);
    seen.add(where);
  }
});

test("each package with a quarantined file applies the quarantine in its vitest config", () => {
  for (const pkg of new Set(entries.map((entry) => entry.package))) {
    const dir = join(REPO_ROOT, pkg);
    const config = readdirSync(dir).find((name) => /^vitest\.config\.[cm]?[jt]s$/.test(name));
    assert.ok(config, `${pkg} has a vitest config`);
    const source = readFileSync(join(dir, config), "utf8");
    assert.match(
      source,
      /withQuarantine\(import\.meta\.url,/,
      `${pkg}/${config} wraps its config in withQuarantine`,
    );
  }
});

test("each quarantined file links the issue that tracks its fix", () => {
  const missing = entries.filter((entry) => !ISSUE.test(entry.issue ?? ""));
  assert.deepEqual(
    missing.map((entry) => `${entry.package}/${entry.file}: ${entry.issue}`),
    [],
    "file one issue per package on future-agi/omega and put its URL in each entry's issue field",
  );
});

test("withQuarantine handles whole-file, test-level, platform, and environment filtering cleanly", () => {
  const root = mkdtempSync(join(tmpdir(), "omega-quarantine-"));
  try {
    const pkgDir = join(root, "packages", "demo");
    const srcDir = join(root, "packages", "src-dir");
    mkdirSync(pkgDir, { recursive: true });
    mkdirSync(srcDir, { recursive: true });
    writeFileSync(
      join(pkgDir, "package.json"),
      JSON.stringify({ scripts: { test: "vitest run" } }),
    );
    writeFileSync(
      join(srcDir, "package.json"),
      JSON.stringify({ scripts: { test: "vitest run --dir src --exclude '**/*.live.test.ts'" } }),
    );
    const list = [
      {
        package: "packages/demo",
        file: "src/a.test.ts",
        reason: "fails on main",
        owner: "@nik13",
        issue: "x",
      },
      {
        package: "packages/demo",
        file: "src/partial.test.ts",
        tests: ["suite skips one failing case"],
        reason: "1 test fails",
        owner: "@nik13",
        issue: "x",
      },
      {
        package: "packages/demo",
        file: "src/gh-only.test.ts",
        environments: ["github-actions"],
        reason: "runner only",
        owner: "@nik13",
        issue: "x",
      },
      {
        package: "packages/src-dir",
        file: "src/b/c.test.ts",
        reason: "fails on main",
        owner: "@nik13",
        issue: "x",
      },
      {
        package: "packages/other",
        file: "src/d.test.ts",
        reason: "fails on main",
        owner: "@nik13",
        issue: "x",
      },
    ];
    assert.equal(testDir(pkgDir), ".");
    assert.equal(testDir(srcDir), "src");
    // Whole-file entries are excluded in default mode; test-level entries remain included in default mode;
    // github-actions-only entries apply only when GITHUB_ACTIONS=true.
    assert.deepEqual(quarantinedGlobs(pkgDir, list, root, process.platform, { env: {} }), [
      "src/a.test.ts",
    ]);
    assert.deepEqual(
      quarantinedGlobs(pkgDir, list, root, process.platform, { env: { GITHUB_ACTIONS: "true" } }),
      ["src/a.test.ts", "src/gh-only.test.ts"],
    );
    assert.deepEqual(
      quarantinedGlobs(pkgDir, list, root, process.platform, {
        includeTestLevel: true,
        excludedFiles: ["src/a.test.ts"],
        env: {},
      }),
      ["src/partial.test.ts"],
    );
    assert.deepEqual(quarantinedGlobs(srcDir, list, root), ["b/c.test.ts"]);

    assert.equal(isEntryActive(list[2], "linux", {}), false);
    assert.equal(isEntryActive(list[2], "linux", { GITHUB_ACTIONS: "true" }), true);
    const unix = [{ ...list[0], platforms: ["linux", "darwin"] }];
    assert.equal(isEntryActive(unix[0], "linux", {}), true);
    assert.equal(isEntryActive(unix[0], "win32", {}), false);

    const url = (dir) => pathToFileURL(join(dir, "vitest.config.ts")).href;
    const base = { test: { include: ["src/**/*.test.ts"], setupFiles: ["./setup.ts"] } };
    const skipped = withQuarantine(url(pkgDir), base, { env: {}, entries: list, root });
    assert.deepEqual(skipped.test.include, ["src/**/*.test.ts"]);
    assert.ok(
      skipped.test.exclude.includes("**/node_modules/**"),
      "keeps vitest's default exclude when the config sets none",
    );
    assert.equal(skipped.test.exclude.at(-1), "src/a.test.ts");
    assert.deepEqual(skipped.test.setupFiles, ["./setup.ts", QUARANTINE_SETUP_PATH]);

    const own = withQuarantine(
      url(pkgDir),
      { test: { exclude: ["**/fixtures/**"] } },
      { env: {}, entries: [], root },
    );
    assert.deepEqual(
      own.test.exclude,
      ["**/fixtures/**"],
      "keeps a config's own exclude and adds nothing when nothing is quarantined",
    );

    const only = withQuarantine(url(pkgDir), base, {
      env: {
        OMEGA_TEST_QUARANTINED: "only",
        [QUARANTINE_EXCLUDE_ENV]: "src/partial.test.ts",
      },
      entries: list,
      root,
    });
    assert.deepEqual(only.test.include, ["src/a.test.ts"]);
    assert.equal(only.test.exclude.includes("src/a.test.ts"), false);
    assert.equal(only.test.passWithNoTests, true);

    // Inline projects (the CLI's parallel and serial groups): each runs only the listed files it would run itself.
    const two = [
      {
        package: "packages/demo",
        file: "src/a.test.ts",
        reason: "fails on main",
        owner: "@nik13",
        issue: "x",
      },
      {
        package: "packages/demo",
        file: "src/serial.test.ts",
        reason: "fails on main",
        owner: "@nik13",
        issue: "x",
      },
    ];
    const projects = {
      test: {
        projects: [
          { extends: true, test: { name: "main", exclude: ["src/serial.test.ts"] } },
          {
            extends: true,
            test: { name: "serial", include: ["src/serial.test.ts", "src/other.test.ts"] },
          },
        ],
      },
    };
    const projectsSkipped = withQuarantine(url(pkgDir), projects, { env: {}, entries: two, root });
    assert.deepEqual(
      projectsSkipped.test.exclude.slice(-2),
      ["src/a.test.ts", "src/serial.test.ts"],
      "the projects inherit the root exclude",
    );
    const projectsOnly = withQuarantine(url(pkgDir), projects, {
      env: { OMEGA_TEST_QUARANTINED: "only" },
      entries: two,
      root,
    });
    assert.equal(projectsOnly.test.include, undefined);
    assert.deepEqual(
      projectsOnly.test.projects.map((project) => project.test.include),
      [["src/a.test.ts"], ["src/serial.test.ts"]],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
