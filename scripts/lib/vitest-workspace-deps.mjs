// How a package's tests load the built output (`dist`) of other workspace packages.
//
// Vitest runs every module outside node_modules through its own transform and loader, and pnpm links workspace
// packages by their real path (packages/<name>/dist), so each test file loaded, for example, the whole of
// @omega/core's dist through Vitest's loader again: most of a test file's time. withWorkspaceDist makes a package's
// tests load workspace dist with Node's own loader instead (WORKSPACE_DIST_EXTERNAL); each test file still runs in a
// fresh process.
//
// What Node's loader cannot do is let a test file reach into that code: a `vi.mock`/`vi.doMock` does not replace a
// module that dist code imports, `vi.resetModules` does not give later imports fresh dist module state, a spy or
// assignment on a Node built-in module object (`vi.spyOn(fs, ...)`) is not seen by dist code that imported the
// function by name, a workspace package's namespace cannot be spied on, and a module the test writes that imports the
// package's TypeScript source by its `.js` URL cannot be loaded by dist code (only Vitest maps `.js` to `.ts`). Files
// that do any of these keep Vitest's loader for everything (reachesIntoDist, run as a separate "-inline" project).
// The match is on the file's text, so a new test file is placed without a list to keep. Projects that run several
// files in one process (singleFork, isolate: false) keep Vitest's loader too: Node's module cache would carry one
// file's module state into the next. Plain JavaScript so the vitest configs load it without a build.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { configDefaults } from "vitest/config";

/** Workspace packages' built output, loaded by Node instead of Vitest (vitest `server.deps.external`). */
export const WORKSPACE_DIST_EXTERNAL = Object.freeze([/\/packages\/[^/]+\/dist\//]);

// Module-graph calls: a mock, or a reset whose later imports expect fresh module state (Node keeps dist cached).
const MODULE_MOCK = /\bvi\.(mock|doMock|unmock|doUnmock|resetModules|importActual|importMock)\s*\(/;
// Generated module text that imports a source module by URL: `${JSON.stringify(new URL("./x.js", import.meta.url))}`.
const SOURCE_URL_IN_GENERATED_CODE =
  /(?:JSON\.stringify\(|\$\{)\s*new URL\(\s*["']\.{1,2}\/[^"']+\.js["'],\s*import\.meta\.url\s*\)/;
const BUILTIN_IMPORT =
  /import\s+(?!type\b)([^;]*?)\s+from\s+["'](?:node:)?(?:assert|async_hooks|buffer|child_process|cluster|console|crypto|dgram|diagnostics_channel|dns|events|fs|fs\/promises|http|http2|https|inspector|module|net|os|path|perf_hooks|process|querystring|readline|sqlite|stream|string_decoder|timers|timers\/promises|tls|tty|url|util|v8|vm|worker_threads|zlib)["']/g;

// A namespace import of a workspace package: under Node's loader its exports cannot be spied on or replaced.
const WORKSPACE_NAMESPACE_IMPORT =
  /import\s+\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s+["']@omega\/[^"']+["']/g;

// A namespace a dynamic import binds: `const core = await import("@omega/core")`, `const fs = await import("node:fs")`.
const DYNAMIC_NAMESPACE_IMPORT =
  /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*await\s+import\(\s*["'](?:@omega\/[^"']+|node:[\w/]+)["']\s*\)/g;

/** The local names an import clause binds: `a`, `* as b`, `{ c, d as e }` give a, b, c, e. */
function importedNames(clause) {
  return clause
    .replace(/[{}*,]/g, " ")
    .replace(/\b[A-Za-z_$][\w$]*\s+as\s+/g, "")
    .split(/\s+/)
    .filter((name) => /^[A-Za-z_$][\w$]*$/.test(name) && name !== "type" && name !== "as");
}

/**
 * Whether a test file with this text mocks a module, patches a Node built-in module object or a workspace namespace,
 * or writes a module that imports the package's source by URL.
 */
export function reachesIntoDist(text) {
  if (MODULE_MOCK.test(text) || SOURCE_URL_IN_GENERATED_CODE.test(text)) return true;
  const names = new Set();
  for (const match of text.matchAll(BUILTIN_IMPORT))
    for (const name of importedNames(match[1])) names.add(name);
  for (const match of text.matchAll(WORKSPACE_NAMESPACE_IMPORT)) names.add(match[1]);
  for (const match of text.matchAll(DYNAMIC_NAMESPACE_IMPORT)) names.add(match[1]);
  if (names.size === 0) return false;
  const alternatives = [...names]
    .map((name) => name.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&"))
    .join("|");
  const patched = new RegExp(
    `\\bvi\\.(spyOn|replaceProperty)\\(\\s*(${alternatives})(?![\\w$])|(?<![\\w$.])(${alternatives})(\\.[A-Za-z_$][\\w$]*)+\\s*=(?!=)|Object\\.(defineProperty|assign)\\(\\s*(${alternatives})(?![\\w$])`,
  );
  return patched.test(text);
}

const SKIPPED_DIRECTORIES = new Set(["node_modules", "dist", ".git", ".omega"]);
const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$/;

function* testFilesUnder(root, relative) {
  for (const entry of readdirSync(join(root, relative), { withFileTypes: true })) {
    const path = relative === "" ? entry.name : `${relative}/${entry.name}`;
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRECTORIES.has(entry.name)) yield* testFilesUnder(root, path);
    } else if (entry.isFile() && TEST_FILE.test(entry.name)) {
      yield path;
    }
  }
}

// A shared test module a test file imports (`./x.test-helper.js`, `.test-support`, `.fixture`): its mocks and spies run
// in the test file's process.
const TEST_SUPPORT_IMPORT =
  /from\s+["'](\.{1,2}\/[^"']*\.(?:test-support|test-helper|test-helpers|fixture))(?:\.[cm]?[jt]sx?)?["']/g;
const SUPPORT_EXTENSIONS = [".ts", ".tsx", ".mts", ".js", ".mjs"];

/** The text of a test file and of the shared test modules it imports (transitively). */
function textWithSupport(file, seen = new Set()) {
  if (seen.has(file)) return "";
  seen.add(file);
  const text = readFileSync(file, "utf8");
  let all = text;
  for (const match of text.matchAll(TEST_SUPPORT_IMPORT)) {
    const base = join(dirname(file), match[1]);
    const found = SUPPORT_EXTENSIONS.map((ext) => base + ext).find((candidate) =>
      existsSync(candidate),
    );
    if (found !== undefined) all += `\n${textWithSupport(found, seen)}`;
  }
  return all;
}

/**
 * The test files of the package whose config is `configUrl` that reach into dist code (reachesIntoDist, over the file
 * and the shared test modules it imports), as paths relative to the package (`src/a.test.ts`), sorted. Skips
 * node_modules, dist, .git and .omega.
 */
export function filesThatReachIntoDist(configUrl) {
  const packageDir = dirname(fileURLToPath(configUrl));
  return [...testFilesUnder(packageDir, "")]
    .filter((file) => reachesIntoDist(textWithSupport(join(packageDir, file))))
    .sort();
}

/**
 * A glob as vitest's include/exclude use it (`**`, `*`, `?`, `[jt]`, `{a,b}`, `?(c|m)`), as a RegExp for a
 * package-relative path.
 */
export function globToRegExp(glob) {
  let out = "";
  const closers = [];
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i];
    if (ch === "*" && glob[i + 1] === "*") {
      i += 1;
      if (glob[i + 1] === "/") {
        i += 1;
        out += "(?:.*/)?";
      } else {
        out += ".*";
      }
    } else if ("?*+@!".includes(ch) && glob[i + 1] === "(") {
      i += 1;
      out += "(?:";
      closers.push({ "?": ")?", "*": ")*", "+": ")+", "@": ")", "!": ")" }[ch]);
    } else if (ch === "*") out += "[^/]*";
    else if (ch === "?") out += "[^/]";
    else if (ch === "{") {
      out += "(?:";
      closers.push(")");
    } else if ((ch === "}" || ch === ")") && closers.length > 0) out += closers.pop();
    else if ((ch === "," || ch === "|") && closers.length > 0) out += "|";
    else if (ch === "[") {
      const end = glob.indexOf("]", i + 1);
      out += glob.slice(i, end + 1);
      i = end;
    } else out += ch.replace(/[.+^$()|\\]/g, "\\$&");
  }
  return new RegExp(`^${out}$`);
}

const matchesAny = (file, globs) => globs.some((glob) => globToRegExp(glob).test(file));

const runsFilesInOneProcess = (test) =>
  test?.isolate === false ||
  test?.poolOptions?.forks?.singleFork === true ||
  test?.poolOptions?.threads?.singleThread === true;

const external = () => ({ deps: { external: [...WORKSPACE_DIST_EXTERNAL] } });

/**
 * The package's vitest config with workspace dist loaded by Node (see the top of this file). A config without
 * projects becomes, when some file reaches into dist, two projects: `<name>` (Node's loader) and `<name>-inline`
 * (Vitest's loader, the files reachesIntoDist picks plus `inline`); with none, it keeps its shape. A config with
 * projects gets the same split for each project that gives every file its own process; a config or project that runs
 * its files in one process stays on Vitest's loader. Adds
 * cliExcludeInEveryProject.
 */
export function withWorkspaceDist(configUrl, config, { inline = [] } = {}) {
  const reach = [...new Set([...filesThatReachIntoDist(configUrl), ...inline])].sort();
  const test = config.test ?? {};
  const plugins = [...(config.plugins ?? []), cliExcludeInEveryProject()];
  const rootInclude = test.include ?? configDefaults.include;
  const rootExclude = test.exclude ?? configDefaults.exclude;

  const split = (name, projectTest) => {
    const include = projectTest.include ?? rootInclude;
    const exclude = projectTest.exclude ?? rootExclude;
    const inlineFiles = reach.filter(
      (file) => matchesAny(file, include) && !matchesAny(file, exclude),
    );
    if (inlineFiles.length === 0) return [{ test: { ...projectTest, name, server: external() } }];
    return [
      { test: { ...projectTest, name, exclude: [...exclude, ...inlineFiles], server: external() } },
      { test: { ...projectTest, name: `${name}-inline`, include: inlineFiles } },
    ];
  };

  if (test.projects === undefined) {
    if (runsFilesInOneProcess(test)) return { ...config, plugins };
    const name = basename(dirname(fileURLToPath(configUrl)));
    const [only, second] = split(name, { include: rootInclude });
    if (second === undefined) return { ...config, plugins, test: { ...test, server: external() } };
    // A project that extends the root appends its include to the root's, so the root keeps none: each project names
    // its own files and every file runs in exactly one of them.
    const { include: _rootInclude, ...rootTest } = test;
    return {
      ...config,
      plugins,
      test: { ...rootTest, projects: [only, second].map((p) => ({ extends: true, ...p })) },
    };
  }
  const projects = test.projects.flatMap((project) => {
    if (runsFilesInOneProcess(project.test)) return [project];
    return split(project.test?.name, project.test ?? {}).map((p) => ({ ...project, ...p }));
  });
  return { ...config, plugins, test: { ...test, projects } };
}

/**
 * A Vitest plugin that applies the command line's `--exclude` to every project. Vitest 3 applies it to the root
 * project only, so with `projects` a `vitest run --exclude '**\/*.live.test.ts'` (the root `pnpm test`) would still
 * run the excluded files a project names.
 */
export function cliExcludeInEveryProject() {
  return {
    name: "omega:cli-exclude-in-every-project",
    configureVitest({ project, vitest }) {
      const extra = vitest.config.cliExclude ?? [];
      const exclude = project.config.exclude;
      for (const pattern of extra) if (!exclude.includes(pattern)) exclude.push(pattern);
    },
  };
}
