// The workspace test quarantine (test/quarantine.json): test files (or specific tests within a file) that fail on main
// and are not fixed yet, each with the package, a plain-words reason, an owner, the issue that tracks the fix, a
// reviewBy date and, optionally, platforms, environments and tests. A package's vitest.config.ts wraps its config in
// withQuarantine(): a default `pnpm test` skips the quarantined files/tests, and `pnpm test:quarantined`
// (OMEGA_TEST_QUARANTINED=only) runs only them, so each one can be checked and taken off the list once it passes.
// Plain JavaScript so the vitest configs load it without a build.
import { readFileSync } from "node:fs";
import { dirname, join, posix, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const QUARANTINE_PATH = join(REPO_ROOT, "test", "quarantine.json");
export const QUARANTINE_SETUP_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  "vitest-quarantine-setup.mjs",
);
export const QUARANTINE_ENV = "OMEGA_TEST_QUARANTINED";
export const QUARANTINE_EXCLUDE_ENV = "OMEGA_TEST_QUARANTINED_EXCLUDE";

// vitest's own default exclude, used when a config names none (setting `exclude` replaces vitest's default).
const VITEST_DEFAULT_EXCLUDE = [
  "**/node_modules/**",
  "**/dist/**",
  "**/cypress/**",
  "**/.{idea,git,cache,output,temp}/**",
  "**/{karma,rollup,webpack,vite,vitest,jest,ava,babel,nyc,cypress,tsup,build,eslint,prettier}.config.*",
];

/** The quarantine entries: `{ package, file, reason, owner, issue, reviewBy?, tests?, platforms?, environments?, flaky? }`. */
export function readQuarantine(path = QUARANTINE_PATH) {
  const data = JSON.parse(readFileSync(path, "utf8"));
  if (!Array.isArray(data?.entries)) throw new Error(`${path}: "entries" must be an array`);
  return data.entries;
}

/** Whether `entry` applies on `platform` and under `env`. */
export function isEntryActive(entry, platform = process.platform, env = process.env) {
  if (entry.platforms !== undefined && !entry.platforms.includes(platform)) return false;
  if (entry.environments !== undefined) {
    return entry.environments.includes("github-actions") && env?.GITHUB_ACTIONS === "true";
  }
  return true;
}

/** The package directory of `packageDir` as the quarantine names it: relative to the repository root, with `/`. */
export function packageKey(packageDir, root = REPO_ROOT) {
  return relative(root, packageDir).split(sep).join("/");
}

/**
 * The directory vitest scans for the package's `test` script: the `--dir <path>` it passes, else the package root.
 * vitest matches `include` and `exclude` relative to that directory, so a file listed as `src/a.test.ts` is excluded
 * as `a.test.ts` when the script runs `vitest run --dir src`.
 */
export function testDir(packageDir) {
  const manifest = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
  const match = /(?:^|\s)--dir[\s=]+(\S+)/.exec(manifest.scripts?.test ?? "");
  return match ? posix.normalize(match[1].replace(/^["']|["']$/g, "")).replace(/\/$/, "") : ".";
}

function toPackageGlob(packageDir, file) {
  const dir = testDir(packageDir);
  const prefix = dir === "." ? "" : `${dir}/`;
  return prefix !== "" && file.startsWith(prefix) ? file.slice(prefix.length) : file;
}

function activeEntriesForPackage(
  packageDir,
  entries = readQuarantine(),
  root = REPO_ROOT,
  platform = process.platform,
  env = process.env,
) {
  const key = packageKey(packageDir, root);
  return entries.filter((entry) => entry.package === key && isEntryActive(entry, platform, env));
}

/**
 * The quarantined files of one package as globs relative to its test directory.
 * By default returns whole-file entries (those without `tests`) for exclusion in normal runs; with `includeTestLevel`,
 * returns both whole-file and test-level entries (for OMEGA_TEST_QUARANTINED=only), minus any `excludedFiles`.
 */
export function quarantinedGlobs(
  packageDir,
  entries = readQuarantine(),
  root = REPO_ROOT,
  platform = process.platform,
  { includeTestLevel = false, excludedFiles = [], env = process.env } = {},
) {
  const excluded = new Set(excludedFiles);
  return activeEntriesForPackage(packageDir, entries, root, platform, env)
    .filter((entry) => includeTestLevel || !Array.isArray(entry.tests))
    .filter((entry) => !excluded.has(entry.file))
    .map((entry) => toPackageGlob(packageDir, entry.file));
}

function withSetupFile(setupFiles, setupPath) {
  if (Array.isArray(setupFiles)) {
    return setupFiles.includes(setupPath) ? setupFiles : [...setupFiles, setupPath];
  }
  if (typeof setupFiles === "string" && setupFiles !== "") {
    return setupFiles === setupPath ? [setupFiles] : [setupFiles, setupPath];
  }
  return [setupPath];
}

/**
 * The package's vitest config with its quarantined files/tests skipped, or, when OMEGA_TEST_QUARANTINED=only, with only
 * those files/tests run. `configUrl` is the config's `import.meta.url`.
 */
export function withQuarantine(
  configUrl,
  config,
  { env = process.env, entries, root = REPO_ROOT, setupFile = QUARANTINE_SETUP_PATH } = {},
) {
  const packageDir = dirname(fileURLToPath(configUrl));
  const resolvedEntries = entries ?? readQuarantine();
  const excludedFiles = (env[QUARANTINE_EXCLUDE_ENV] ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  const only = env[QUARANTINE_ENV] === "only";
  const active = activeEntriesForPackage(packageDir, resolvedEntries, root, process.platform, env);
  const hasTestLevel = active.some(
    (entry) =>
      Array.isArray(entry.tests) && entry.tests.length > 0 && !excludedFiles.includes(entry.file),
  );
  const globs = quarantinedGlobs(packageDir, resolvedEntries, root, process.platform, {
    includeTestLevel: only,
    excludedFiles,
    env,
  });
  const baseTest = config.test ?? {};
  const test = hasTestLevel
    ? { ...baseTest, setupFiles: withSetupFile(baseTest.setupFiles, setupFile) }
    : baseTest;
  const exclude = test.exclude ?? VITEST_DEFAULT_EXCLUDE;
  if (!only) {
    return { ...config, test: { ...test, exclude: [...exclude, ...globs] } };
  }
  if (!Array.isArray(test.projects)) {
    return { ...config, test: { ...test, include: globs, exclude, passWithNoTests: true } };
  }
  const named = new Set(
    test.projects.flatMap((project) =>
      Array.isArray(project?.test?.include) ? project.test.include : [],
    ),
  );
  const projects = test.projects.map((project) => {
    if (typeof project !== "object" || project === null || typeof project.test !== "object")
      return project;
    const own = project.test.include;
    const include = Array.isArray(own)
      ? globs.filter((glob) => own.includes(glob))
      : globs.filter((glob) => !named.has(glob));
    return { ...project, test: { ...project.test, include } };
  });
  return { ...config, test: { ...test, projects, passWithNoTests: true } };
}
