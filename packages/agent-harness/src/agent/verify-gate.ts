import { lstatSync, readFileSync, readdirSync, readlinkSync } from "node:fs";
import { isAbsolute, join, posix, relative, resolve } from "node:path";
import type { ToolCall, ToolResult, VerifyGatePolicy, VerifyGateReport } from "@omega/core";

/**
 * Paths the strict verify gate does not read, list or count as a project check: the verifier's own mount. A benchmark
 * harness mounts its tests at `/tests` (the container fixture in packages/bench official-harbor-runtime-capability.test.ts
 * declares that mount destination), and a command that names it is the grader, not the project's own check.
 */
export const VERIFY_GATE_GRADER_PATHS: readonly string[] = ["/tests"];

/** The file operations discovery uses; injectable so a test can see every path touched. */
export interface VerifyGateFs {
  /** Reads a path's type without following a link; undefined when the path does not exist. */
  lstat(path: string): { isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean } | undefined;
  /** Lists a directory's entry names. */
  readdir(path: string): readonly string[];
  /** Reads a small text file. */
  readFile(path: string): string;
  /** Reads where a symbolic link points, without following it. */
  readlink(path: string): string;
}

/** Options for {@link createVerifyGate}. */
export interface VerifyGateOptions {
  /** Grader paths to guard; default {@link VERIFY_GATE_GRADER_PATHS}. */
  readonly graderPaths?: readonly string[];
  /** File operations; default the node:fs ones. */
  readonly fs?: VerifyGateFs;
  /** When true, reject trivial read-only inspection commands (e.g. `ls`, `cat`, `git status`) as no-entry-point fallback verification. */
  readonly strictFallbackCommands?: boolean;
  /** When true, recognize Go, Cargo, Vitest, Jest, Mocha, and CTest passing summaries in addition to Python/node:test. */
  readonly extendedTestRunners?: boolean;
  /**
   * When true, decompose safe compound verification commands (`&&` / `;` chains and trailing
   * read-only output filter pipes such as `| tail`, `| head`, `| grep`, `| tee`, `| cat`) while
   * remaining strictly fail-closed on any reference to `graderPaths` (`/tests`) and still requiring
   * `exitCode === 0` plus positive passing test evidence. Default false (strict single-command allowlist).
   */
  readonly allowCompoundVerification?: boolean;
  /**
   * When true, a shell line that only reads the workspace (`git status`, `git diff`, `ls`, `cat`, `grep`, ...; see
   * `readOnlyCall`) neither arms the gate nor interrupts a check that ran before it. Default false.
   */
  readonly ignoreReadOnlyCommands?: boolean;
}

const nodeFs: VerifyGateFs = {
  lstat(path) { try { return lstatSync(path); } catch { return undefined; } },
  readdir(path) { try { return readdirSync(path); } catch { return []; } },
  readFile(path) { return readFileSync(path, "utf8").slice(0, 1_000_000); },
  readlink(path) { return readlinkSync(path); }
};

const MAX_ENTRIES = 300;
const MAX_DIRECTORIES = 40;
const SKIPPED_DIRECTORIES = new Set(["node_modules", "target", "dist", "build", "venv", "env", "__pycache__", "vendor"]);
const TEST_FILE = /^(?:test_.*|.*_test)\.py$/u;
/**
 * The top-level file names discovery reads or counts as an entry point, besides {@link TEST_FILE} names: the manifests
 * and the makefiles make reads. One that is a link or not a regular file (a FIFO, a socket, a device) fails discovery
 * closed, since the runner may still read it.
 */
const ENTRY_FILES = new Set(["package.json", "pytest.ini", "conftest.py", "tox.ini", "pyproject.toml", "setup.cfg", "Cargo.toml", "go.mod", "GNUmakefile", "makefile", "Makefile"]);
const entryFile = (name: string): boolean => ENTRY_FILES.has(name) || TEST_FILE.test(name);
const MUTATING = new Set(["file_write", "edit_file", "file_delete", "file_move", "shell", "terminal_exec", "python_session"]);

interface EntryPoints {
  readonly npmScripts: Set<string>;
  readonly makeTargets: Set<string>;
  readonly testFiles: Set<string>;
  readonly runners: Set<string>;
  pytest: boolean;
  tox: boolean;
  go: boolean;
  cargo: boolean;
}

const within = (path: string, root: string): boolean => path === root || path.startsWith(root.endsWith("/") ? root : `${root}/`);

/**
 * The strict verify gate's discovery and matcher for one task workdir.
 *
 * Discovery is structural and value-free: it reads file names, the key names of package.json `scripts`, the section
 * headers of pytest configuration and the target names of a Makefile, and keeps none of their values. Entry points are
 * `package.json` with `scripts.test` or `scripts.test:*`; pytest or unittest configuration (`pytest.ini`,
 * `pyproject.toml` with `[tool.pytest`, `setup.cfg` with `[tool:pytest]`, `tox.ini`, `conftest.py`) or `test_*.py` /
 * `*_test.py` files; a Makefile with a `test:` or `check:` target; a `tests/` or `test/` directory with `.sh` runners
 * or Python tests; `Cargo.toml`; `go.mod`. It does not read or list outside the workdir and does not follow a symbolic
 * link: a link that resolves into a grader path is dropped and reported through `graderPathsAbsent()`. A grader path
 * inside the workdir is never listed, read or entered; when it exists (found by its name in a listing, or by a walk of
 * its parent folders that also finds one past the listing limits or below the scan depth), or when one of its parent
 * folders is a link, `graderPathsAbsent()` is false. A top-level entry-point file (a manifest, a makefile or a
 * `test_*.py` / `*_test.py` file) that is a link, a FIFO, a socket or a device also sets `graderPathsAbsent()` false and
 * no call qualifies, because the runner may still read it; a file `lstat` reports as one of those is not opened. The
 * manifest and makefile names are checked by name, also past the listing limit; a test file among the listed names.
 *
 * Entry-point latch: once any discovery in the gate's life finds an entry point, or has a grader hit, `entryPointsFound()`
 * stays true for the rest of the gate, even when a later discovery finds nothing. Core's no-entry-point fallback, which
 * accepts any successful command, so applies only to a gate whose discoveries have all found nothing; moving a manifest
 * or a tests folder away for one call, or a background command that moves it in and out, does not open it. A project
 * whose entry points the agent really removes keeps the gate needed; its finish is sent back once and then allowed, as
 * for any unsatisfied gate.
 *
 * A call invokes an entry point only as an allowlisted command whose every word parses; anything else is not a check.
 * The call carries only the keys its tool defines (`shell`: `command`, `timeoutMs`, `cwd`, and `background` and
 * `wallClockMs` for a background start; `terminal_exec` also `args`); a `cwd` is resolved like a `cd` word. With `args`, the words are used as given and each must be plain
 * (`[A-Za-z0-9_./:=+,@%-]`). The line is `(cd DIR && | pushd DIR && )* CHECK`: a `cd` or `pushd` word must resolve to real
 * directories inside the workdir (no link), and nothing may come before or after the check. A check is
 * `NAME=value* [timeout ...] [uv|poetry|pipenv run] RUNNER [2>&1]`: `NAME` is one of a few inert names with a plain value,
 * and the only redirect is one final `2>&1`: any other `<` or `>`, quoted or not, refuses the line. The runner is `pytest` or `python -m pytest` with `-q -v -x -s --tb=... -k WORD
 * -m WORD --maxfail=N` and paths; `python -m unittest [-v|-q]` or `discover [-v] [-s DIR]`; a discovered Python test file;
 * `tox` or `tox -e NAMES`; `npm|pnpm|yarn test` or `run <script>` and `bun run <script>` for a discovered script;
 * `make <discovered targets>`; `cargo [+toolchain] test`; `go test` with a few options and package directories; or
 * `bash|sh|zsh|dash [-e|-u|-x|-v] <discovered runner>` or the runner itself. Each word is consumed by that grammar: an
 * unknown option, an extra word, a repeated option, a value outside its characters, or a quoted word that holds a space
 * refuses the line, so does a command containing `?`, `*`, `[`, `]`, `\`, `~` or `$`, a backtick inside double quotes, an
 * unquoted `{` or `}`, a pipe, `;`, `&`, `(`, a comment, or a character other than printable ASCII, space or tab. Every
 * path word (a pytest path, a script, a test file, a package directory) is resolved from the directory the check runs in
 * by `lstat` through the injected file system: links are read and followed until none is left, inside the workdir only,
 * and a path that is missing, leaves the workdir, loops, or is or passes through a grader path refuses. A word with `..`
 * is read both as the file system reads it and as a test runner reads it (`x/..` removed by name first); the two must
 * give the same path. A path word that starts with `@` refuses (pytest reads arguments from a file named by such a
 * word), and so does a `cd` into a grader path. When discovery dropped a link into a grader path or found a grader path
 * inside the workdir, no call qualifies. A check that follows a `cd` is matched against the entry points of
 * the directory it runs in: the nearest `package.json` at or above it and at or below the workdir for `npm|pnpm|yarn|bun`
 * scripts, the first of `GNUmakefile`, `makefile` and `Makefile` in that directory itself for `make`, and a runner script
 * under that directory's `tests/` or `test/`. Pytest, tox, go and cargo keep the workdir's discovery. A Python exec cell
 * qualifies only as a final `sys.exit(pytest.main([...plain strings]))`.
 * The command text is matched and dropped.
 *
 * Background shell jobs: a `shell` call with `background: true` is matched like a blocking one, and the gate keeps the
 * call under the job id its result returned (`observeToolResult`, called with each tool result of the run). The job
 * counts as a check that ran only through `testsRan` on a `shell_output` read of that job id that returns the job's
 * final state: `exited`, exit code 0, not timed out, the whole of the rest of its output read (no `more`), and output
 * that shows a test ran, read as the blocking call's output would be. A start alone, a read while it runs, a kill, a
 * killed, timed-out or failed job, a non-zero exit code, and a job id the run did not start count as nothing. A new run
 * (`startRun`) forgets the jobs.
 */
export function createVerifyGate(workdir: string, options: VerifyGateOptions = {}): VerifyGatePolicy & {
  rediscover(): void;
  /** The counters of the latest run that threw, until the next run starts; undefined when the latest run returned. */
  rejectedReport(): VerifyGateReport | undefined;
  /** Forget a rejected run's counters and background jobs; called as a run starts. */
  startRun(): void;
  /** Sees each finished tool call of the run with its result, so that a background start's job id maps to its call. */
  observeToolResult(call: ToolCall, result: ToolResult): void;
} {
  const fs = options.fs ?? nodeFs;
  const root = resolve(workdir);
  const graders = (options.graderPaths ?? VERIFY_GATE_GRADER_PATHS).map((path) => resolve(path));
  let found: EntryPoints = emptyEntryPoints();
  let dropped = new Set<string>();
  let graderHit = false;
  /** The entry-point latch: some discovery in this gate's life found an entry point or had a grader hit (see `entryPointsFound`). */
  let latched = false;
  let rejected: VerifyGateReport | undefined;
  /** The background `shell` starts of the current run, by the job id each returned. */
  const jobStarts = new Map<string, ToolCall>();
  const underGrader = (path: string): boolean => graders.some((grader) => within(path, grader));

  function emptyEntryPoints(): EntryPoints {
    return { npmScripts: new Set(), makeTargets: new Set(), testFiles: new Set(), runners: new Set(), pytest: false, tox: false, go: false, cargo: false };
  }
  const readText = (path: string): string | undefined => { try { return fs.readFile(path); } catch { return undefined; } };
  /** `lstat` through the injected file system; an error is a missing path. */
  const safeLstat = (path: string): ReturnType<VerifyGateFs["lstat"]> => { try { return fs.lstat(path); } catch { return undefined; } };

  /**
   * The `test` and `check` targets of the makefile make reads in `directory`: the first of `GNUmakefile`, `makefile`
   * and `Makefile` that exists, by `lstat` of any type. Only a plain file gives targets; a first name that is a link or
   * another type gives none, and later names are not read.
   */
  function makefileTargets(directory: string): Set<string> {
    const targets = new Set<string>();
    for (const name of ["GNUmakefile", "makefile", "Makefile"]) {
      const path = join(directory, name);
      if (underGrader(path)) break;
      const info = fs.lstat(path);
      if (info === undefined) continue;
      if (info.isFile()) for (const match of (readText(path) ?? "").matchAll(/^(test|check)[ \t]*:/gmu)) targets.add(match[1]!);
      break;
    }
    return targets;
  }

  function hasEntryPoint(points: EntryPoints): boolean {
    return points.npmScripts.size > 0 || points.makeTargets.size > 0 || points.testFiles.size > 0 || points.runners.size > 0 || points.pytest || points.tox || points.go || points.cargo;
  }

  /**
   * Runs one discovery, then sets the entry-point latch when it found an entry point or had a grader hit. A discovery
   * that throws (only an injected file system can throw) sets the latch too, so a failed discovery fails closed.
   */
  function discover(): void {
    try { discoverOnce(); } catch (error) { latched = true; throw error; }
    if (graderHit || hasEntryPoint(found)) latched = true;
  }

  function discoverOnce(): void {
    const next = emptyEntryPoints();
    const nextDropped = new Set<string>();
    let hit = false;
    if (graders.some((grader) => within(root, grader))) {
      // The workdir is itself inside a grader path: read nothing.
      found = next; dropped = nextDropped; graderHit = true;
      return;
    }
    const names = [...fs.readdir(root)].slice(0, MAX_ENTRIES);
    const directories: string[] = [];
    for (const name of names) {
      const path = join(root, name);
      // A grader path inside the workdir is never looked at: naming it is enough to refuse every call.
      if (underGrader(path)) { nextDropped.add(name); hit = true; continue; }
      const info = fs.lstat(path);
      if (info === undefined) continue;
      if (info.isSymbolicLink()) {
        let target: string | undefined;
        try { target = resolve(root, fs.readlink(path)); } catch { target = undefined; }
        if (target !== undefined && graders.some((grader) => within(target!, grader))) { nextDropped.add(name); hit = true; }
        // A top-level entry-point file that is a link (to a copy, or dangling) fails discovery closed: the runner follows it.
        else if (entryFile(name)) hit = true;
        continue;
      }
      if (info.isDirectory()) {
        if (!name.startsWith(".") && !SKIPPED_DIRECTORIES.has(name)) directories.push(name);
        continue;
      }
      // A top-level entry-point file that is a FIFO, a socket or a device fails discovery closed; it is not opened.
      if (!info.isFile()) { if (entryFile(name)) hit = true; continue; }
      if (name === "package.json") {
        for (const key of scriptNames(readText(path))) next.npmScripts.add(key);
      } else if (name === "pytest.ini" || name === "conftest.py") next.pytest = true;
      else if (name === "tox.ini") { next.tox = true; next.pytest = true; }
      else if (name === "pyproject.toml") { if (readText(path)?.includes("[tool.pytest") === true) next.pytest = true; }
      else if (name === "setup.cfg") { if (readText(path)?.includes("[tool:pytest]") === true) next.pytest = true; }
      else if (name === "Cargo.toml") next.cargo = true;
      else if (name === "go.mod") next.go = true;
      else if (TEST_FILE.test(name)) { next.testFiles.add(name); next.pytest = true; }
    }
    // The entry-point file names are also checked by name, so one that is a link or not a regular file fails discovery
    // closed even when it lies past the first MAX_ENTRIES names of the listing.
    const listed = new Set(names);
    for (const name of ENTRY_FILES) {
      if (listed.has(name) || underGrader(join(root, name))) continue;
      const info = fs.lstat(join(root, name));
      if (info !== undefined && (info.isSymbolicLink() || (!info.isFile() && !info.isDirectory()))) hit = true;
    }
    for (const target of makefileTargets(root)) next.makeTargets.add(target);
    // tests/ and test/ first, then other top-level folders, each two levels deep at most.
    const ordered = [...directories.filter((name) => name === "tests" || name === "test"), ...directories.filter((name) => name !== "tests" && name !== "test")].slice(0, MAX_DIRECTORIES);
    const nested = { dropped: nextDropped, hit };
    for (const name of ordered) scan(name, name === "tests" || name === "test", 0, next, nested);
    found = next; dropped = nextDropped; graderHit = nested.hit || graderInside();
  }

  /**
   * Whether a grader path inside the workdir exists, found without discovery's caps: each proper prefix of the grader is
   * `lstat`ed in order (missing or not a directory: this grader is absent; a link or an error: found, since a link prefix
   * cannot be followed safely), then the grader's parent is listed and the grader's own name looked for. Only the
   * prefixes and the parent are touched, never the grader. A prefix inside another grader is left to that grader.
   */
  function graderInside(): boolean {
    for (const grader of graders) {
      if (grader === root || !within(grader, root)) continue;
      const parts = grader.slice(root.length).split("/").filter((part) => part !== "");
      const name = parts.at(-1);
      if (name === undefined) continue;
      let present = true;
      for (let depth = 1; depth < parts.length && present; depth += 1) {
        const prefix = join(root, ...parts.slice(0, depth));
        if (underGrader(prefix)) { present = false; break; }
        let info: ReturnType<VerifyGateFs["lstat"]>;
        try { info = fs.lstat(prefix); } catch { return true; }
        if (info === undefined) present = false;
        else if (info.isSymbolicLink()) return true;
        else if (!info.isDirectory()) present = false;
      }
      if (!present) continue;
      const parent = join(root, ...parts.slice(0, -1));
      if (parent !== root && underGrader(parent)) continue;
      let names: readonly string[];
      try { names = fs.readdir(parent); } catch { return true; }
      if (names.includes(name)) return true;
    }
    return false;
  }

  function scan(folder: string, testsFolder: boolean, depth: number, next: EntryPoints, nested: { dropped: Set<string>; hit: boolean }): void {
    for (const name of [...fs.readdir(join(root, folder))].slice(0, MAX_ENTRIES)) {
      const child = posix.join(folder, name);
      if (underGrader(join(root, child))) { nested.dropped.add(child); nested.hit = true; continue; }
      const info = fs.lstat(join(root, child));
      if (info === undefined) continue;
      if (info.isSymbolicLink()) {
        // A link nested in a folder is resolved against its own directory. One that lands in a grader path is dropped
        // by its workdir-relative path; the grader itself is never listed, read or entered. Other links stay skipped.
        let target: string | undefined;
        try { target = resolve(join(root, folder), fs.readlink(join(root, child))); } catch { target = undefined; }
        if (target !== undefined && graders.some((grader) => within(target!, grader))) { nested.dropped.add(child); nested.hit = true; }
        continue;
      }
      if (info.isDirectory()) { if (depth < 1 && !name.startsWith(".") && !SKIPPED_DIRECTORIES.has(name)) scan(child, testsFolder, depth + 1, next, nested); continue; }
      if (!info.isFile()) continue;
      if (TEST_FILE.test(name)) { next.testFiles.add(child); next.pytest = true; }
      else if (testsFolder && name.endsWith(".sh")) next.runners.add(child);
    }
  }

  discover();

  /**
   * The names of an npm-family `package.json` `scripts` that `keep` accepts, by default the entry points (`test`,
   * `test:*`); none when it is not JSON.
   */
  function scriptNames(text: string | undefined, keep = (key: string): boolean => key === "test" || key.startsWith("test:")): Set<string> {
    const names = new Set<string>();
    try {
      const scripts = text === undefined ? undefined : (JSON.parse(text) as { scripts?: unknown }).scripts;
      if (scripts !== null && typeof scripts === "object" && !Array.isArray(scripts)) {
        for (const key of Object.keys(scripts)) if (keep(key)) names.add(key);
      }
    } catch { /* not JSON: no entry point */ }
    return names;
  }

  const directoryParts = (cwd: string): string[] => (cwd === "" ? [] : cwd.split("/"));

  /**
   * The `package.json` a check run in `cwd` (a verified workdir-relative directory, "" for the workdir) sees: the nearest
   * one at or above it and at or below the workdir, as npm searches. The search stops at the workdir and never reads
   * above it. Undefined when there is none, or the nearest one is not a plain file or lies in a grader path.
   */
  function nearestPackageJson(cwd: string): string | undefined {
    if (graders.some((grader) => within(root, grader))) return undefined;
    const parts = directoryParts(cwd);
    for (let depth = parts.length; depth >= 0; depth -= 1) {
      const path = join(root, ...parts.slice(0, depth), "package.json");
      if (underGrader(path)) return undefined;
      const info = safeLstat(path);
      if (info === undefined) continue;
      return info.isFile() ? path : undefined;
    }
    return undefined;
  }

  /** The npm-family test scripts a check run in `cwd` sees, from {@link nearestPackageJson}; not JSON defines no script. */
  function npmScriptsAt(cwd: string): ReadonlySet<string> {
    if (cwd === "") return found.npmScripts;
    const path = nearestPackageJson(cwd);
    return path === undefined ? new Set() : scriptNames(readText(path));
  }

  /** The Makefile targets and `tests/`/`test/` runners of the directory `cwd` itself; make and the runners do not search upward. */
  function localEntries(cwd: string): { readonly makeTargets: ReadonlySet<string>; readonly runners: ReadonlySet<string> } {
    if (cwd === "") return found;
    const local = emptyEntryPoints();
    if (graders.some((grader) => within(root, grader))) return local;
    for (const target of makefileTargets(join(root, cwd))) local.makeTargets.add(target);
    const unused = { dropped: new Set<string>(), hit: false };
    for (const name of ["tests", "test"]) {
      const folder = posix.join(cwd, name);
      if (underGrader(join(root, folder))) continue;
      const info = safeLstat(join(root, folder));
      if (info !== undefined && info.isDirectory() && !info.isSymbolicLink()) scan(folder, true, 0, local, unused);
    }
    return local;
  }

  /**
   * Resolves a `cd` or `pushd` word lexically from `cwd`, one component at a time through the injected file system:
   * each component is `lstat`ed and must be a real directory (not a link, not missing). `..` may only undo a component
   * already checked, and an absolute word must start with the workdir. Nothing beyond the workdir is read; a word that
   * cannot be resolved this way is undefined.
   */
  function resolveDirectory(cwd: string, word: string): string | undefined {
    let rest = word;
    const stack = directoryParts(cwd);
    if (isAbsolute(word)) {
      if (!within(word, root)) return undefined;
      rest = word.slice(root.length);
      stack.length = 0;
    }
    for (const part of rest.split("/")) {
      if (part === "" || part === ".") continue;
      if (part === "..") { if (stack.length === 0) return undefined; stack.pop(); continue; }
      const full = join(root, ...stack, part);
      if (underGrader(full)) return undefined;
      const info = safeLstat(full);
      if (info === undefined || info.isSymbolicLink() || !info.isDirectory()) return undefined;
      stack.push(part);
    }
    return stack.join("/");
  }

  type Resolved = { readonly path: string; readonly type: "file" | "directory" };

  /**
   * Walks `queue` from the workdir-relative `start` through the injected file system only. Components are taken left to
   * right; `..` pops the walked path; every link met is read and its target put in front of the remaining components
   * until no link is left (at most 40 hops). A path that is missing, leaves the workdir, loops, or is or passes through
   * a grader path is undefined, and nothing outside the workdir is ever looked at.
   */
  function walk(start: readonly string[], parts: readonly string[]): Resolved | undefined {
    let stack = [...start];
    let queue = [...parts];
    let hops = 0;
    while (queue.length > 0) {
      const part = queue.shift()!;
      if (part === "" || part === ".") continue;
      if (part === "..") { if (stack.length === 0) return undefined; stack.pop(); continue; }
      const full = join(root, ...stack, part);
      if (underGrader(full)) return undefined;
      const info = safeLstat(full);
      if (info === undefined) return undefined;
      if (!info.isSymbolicLink()) { stack.push(part); continue; }
      hops += 1;
      if (hops > 40) return undefined;
      let target: unknown;
      try { target = fs.readlink(full); } catch { return undefined; }
      if (typeof target !== "string" || target === "") return undefined;
      if (isAbsolute(target)) {
        if (!within(target, root) || underGrader(resolve(target))) return undefined;
        stack = [];
        queue = [...target.slice(root.length).split("/"), ...queue];
      } else queue = [...target.split("/"), ...queue];
    }
    const path = stack.join("/");
    if (stack.length === 0) return { path, type: "directory" };
    const finalPath = join(root, ...stack);
    if (underGrader(finalPath)) return undefined;
    const last = safeLstat(finalPath);
    if (last === undefined || last.isSymbolicLink()) return undefined;
    if (last.isDirectory()) return { path, type: "directory" };
    return last.isFile() ? { path, type: "file" } : undefined;
  }

  /**
   * Resolves a path word from `cwd` to a workdir-relative real path and its type, through the injected file system only.
   * The word is read twice, and both readings must give the same path and type. The kernel reads it as given: each
   * link met is followed and a later `..` leaves the link's target ({@link walk} on the word). A test runner (pytest's
   * `absolutepath`, unittest's `os.path.abspath`) first removes `x/..` by name, so `..` undoes the word's own previous
   * name, then follows links ({@link walk} on that lexical list). A word whose lexical list leaves the workdir, a word
   * that starts with `@` (pytest would read more arguments from a file of that name), and a word the two readings resolve
   * differently are undefined.
   */
  function resolveInside(cwd: string, word: string): Resolved | undefined {
    if (word.startsWith("@")) return undefined;
    let start: string[];
    let parts: string[];
    if (isAbsolute(word)) {
      if (!within(word, root)) return undefined;
      start = [];
      parts = word.slice(root.length).split("/");
    } else { start = directoryParts(cwd); parts = word.split("/"); }
    const kernel = walk(start, parts);
    if (kernel === undefined || !parts.includes("..")) return kernel;
    const lexical = [...start];
    for (const part of parts) {
      if (part === "" || part === ".") continue;
      if (part === "..") { if (lexical.length === 0) return undefined; lexical.pop(); continue; }
      lexical.push(part);
    }
    const runner = walk([], lexical);
    return runner !== undefined && runner.path === kernel.path && runner.type === kernel.type ? kernel : undefined;
  }

  /** Splits a command into words, unquoting them; undefined for an unterminated quote or a word that is empty or holds a space or tab once unquoted. */
  const tokens = (command: string): string[] | undefined => {
    const out: string[] = [];
    let current = "", quote: string | undefined, started = false;
    const push = (): boolean => {
      if (!started) return true;
      if (current === "" || /[ \t]/u.test(current)) return false;
      out.push(current); current = ""; started = false;
      return true;
    };
    for (const ch of command) {
      if (quote !== undefined) { if (ch === quote) quote = undefined; else current += ch; continue; }
      if (ch === "'" || ch === "\"") { quote = ch; started = true; continue; }
      if (ch === " " || ch === "\t") { if (!push()) return undefined; continue; }
      current += ch; started = true;
    }
    if (quote !== undefined || !push()) return undefined;
    return out;
  };

  /**
   * Segments of a command joined only by `&&`; undefined when any other control operator appears outside quotes, when
   * a word starts with an unquoted `#` (the rest of the line is a comment), or when the text holds a character other
   * than printable ASCII, space or tab (a shell splits words on space and tab only, so a form feed or a no-break space
   * would glue two words together).
   */
  function segments(command: string): string[] | undefined {
    if (/[^\x20-\x7e\t]/u.test(command)) return undefined;
    const out: string[] = [];
    let current = "", quote: string | undefined;
    for (let i = 0; i < command.length; i += 1) {
      const ch = command[i]!;
      // A backtick still substitutes inside double quotes.
      if (quote === "\"" && ch === "`") return undefined;
      if (quote !== undefined) { current += ch; if (ch === quote) quote = undefined; continue; }
      if (ch === "'" || ch === "\"") { quote = ch; current += ch; continue; }
      if (ch === "#" && (current === "" || current.endsWith(" ") || current.endsWith("\t"))) return undefined;
      if (ch === "&" && command[i + 1] === "&") { out.push(current); current = ""; i += 1; continue; }
      if (ch === "&" && current.endsWith(">")) { current += ch; continue; }
      // An unquoted brace can expand a word into several (`{--co,}`).
      if (ch === "{" || ch === "}") return undefined;
      if (ch === "|" || ch === ";" || ch === "&" || ch === "\n" || ch === "`" || (ch === "$" && command[i + 1] === "(") || ch === "(") return undefined;
      current += ch;
    }
    out.push(current);
    return out;
  }

  // The only names a leading `NAME=value` may set: names that change no program lookup, shell start-up or runner behaviour.
  // PYTHONOPTIMIZE is never inert: it strips assert statements like -O.
  const INERT_ENV = new Set(["CI", "NO_COLOR", "TERM", "LANG", "LC_ALL", "TZ", "PYTHONUNBUFFERED", "PYTHONDONTWRITEBYTECODE", "PYTHONHASHSEED", "RUST_BACKTRACE"]);
  const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/u;
  const ENV_VALUE = /^[A-Za-z0-9_.:-]*$/u;
  // No -O or -OO: they strip assert statements, so a failing test can print OK.
  const PYTHON_FLAGS = new Set(["-B", "-I", "-E", "-s", "-S", "-u", "-q", "-b", "-bb"]);
  const UV_FLAGS = new Set(["--frozen", "--locked", "--no-sync", "--offline", "-q", "--quiet"]);
  const WORD_VALUE = /^[A-Za-z0-9_]+$/u;
  const PYTEST_NODE = /^[A-Za-z0-9_]+(?:::[A-Za-z0-9_]+)*$/u;
  const POSITIVE = /^[1-9][0-9]*$/u;
  const TOX_ENVS = /^[A-Za-z0-9_][A-Za-z0-9_-]*(?:,[A-Za-z0-9_][A-Za-z0-9_-]*)*$/u;
  const ARGV_WORD = /^[A-Za-z0-9_./:=+,@%-]+$/u;

  /** The kind of runner a matched check is: it picks the evidence `testsRan` reads. */
  type CheckKind = "pytest" | "unittest" | "pyfile" | "tox" | "script" | "go" | "cargo" | "jstest" | "typecheck";
  interface Check { readonly kind: CheckKind; /** The line ended in `2>&1`: stderr is in stdout. */ readonly merged: boolean; /** A pipe, `;` or `||` can hide the runner's exit code. */ readonly exitHidden?: true }

  /** Each option at most once; the key of a repeated one refuses. */
  const once = (seen: Set<string>, key: string): boolean => { if (seen.has(key)) return false; seen.add(key); return true; };

  /** Words after `pytest`: the allowlisted options once each, and paths (`PATH` or `PATH::NODE`) that resolve inside the workdir. */
  function pytestWords(rest: readonly string[], cwd: string): boolean {
    const seen = new Set<string>();
    for (let i = 0; i < rest.length; i += 1) {
      const word = rest[i]!;
      // pytest reads more arguments from the file a word starting with `@` names.
      if (word.startsWith("@")) return false;
      if (word === "-q" || word === "-v" || word === "-x" || word === "-s" || word === "--no-header" || word === "--color=no") { if (!once(seen, word)) return false; continue; }
      if (/^--tb=(?:auto|long|short|line|native|no)$/u.test(word)) { if (!once(seen, "--tb")) return false; continue; }
      if (word === "-k" || word === "-m") {
        if (!WORD_VALUE.test(rest[i + 1] ?? "") || !once(seen, word)) return false;
        i += 1; continue;
      }
      if (word === "--maxfail") {
        if (!POSITIVE.test(rest[i + 1] ?? "") || !once(seen, "--maxfail")) return false;
        i += 1; continue;
      }
      if (/^--maxfail=[1-9][0-9]*$/u.test(word)) { if (!once(seen, "--maxfail")) return false; continue; }
      if (word.startsWith("-")) return false;
      const at = word.indexOf("::");
      if (at >= 0 && !PYTEST_NODE.test(word.slice(at + 2))) return false;
      if (resolveInside(cwd, at < 0 ? word : word.slice(0, at)) === undefined) return false;
    }
    return true;
  }

  /** Words after `python -m unittest`: `[-v|-q]`, or `discover [-v] [-s DIR]`. */
  function unittestWords(rest: readonly string[], cwd: string): boolean {
    if (rest[0] !== "discover") return rest.length === 0 || (rest.length === 1 && (rest[0] === "-v" || rest[0] === "-q"));
    const seen = new Set<string>();
    for (let i = 1; i < rest.length; i += 1) {
      const word = rest[i]!;
      if (word === "-v") { if (!once(seen, word)) return false; continue; }
      if (word === "-s") {
        const dir = rest[i + 1];
        if (dir === undefined || dir.startsWith("-") || !once(seen, word) || resolveInside(cwd, dir)?.type !== "directory") return false;
        i += 1; continue;
      }
      return false;
    }
    return true;
  }

  /** `python[0-9.]* [flags] -m pytest|unittest ...` or `python[0-9.]* [flags] <discovered test file>`; never `-c`. */
  function pythonCheck(rest: readonly string[], cwd: string): Check | undefined {
    const seen = new Set<string>();
    let at = 0;
    while (at < rest.length && PYTHON_FLAGS.has(rest[at]!)) { if (!once(seen, rest[at]!)) return undefined; at += 1; }
    const word = rest[at];
    if (word === undefined) return undefined;
    if (word === "-m") {
      const module = rest[at + 1];
      const after = rest.slice(at + 2);
      if (module === "pytest") return found.pytest && pytestWords(after, cwd) ? { kind: "pytest", merged: false } : undefined;
      if (module === "unittest") return (found.testFiles.size > 0 || found.pytest) && unittestWords(after, cwd) ? { kind: "unittest", merged: false } : undefined;
      return undefined;
    }
    if (word.startsWith("-") || at + 1 !== rest.length) return undefined;
    const resolved = resolveInside(cwd, word);
    return resolved?.type === "file" && found.testFiles.has(resolved.path) ? { kind: "pyfile", merged: false } : undefined;
  }

  function npmCheck(program: string, rest: readonly string[], cwd: string): boolean {
    const scripts = npmScriptsAt(cwd);
    if (rest.length === 1 && rest[0] === "test") return program !== "bun" && scripts.has("test");
    if (rest.length === 2 && (rest[0] === "run" || (rest[0] === "run-script" && program === "npm"))) return scripts.has(rest[1]!);
    return false;
  }

  function cargoCheck(rest: readonly string[]): boolean {
    let at = 0;
    if (rest[0] !== undefined && /^\+[A-Za-z0-9._-]+$/u.test(rest[0])) at = 1;
    if (rest[at] !== "test") return false;
    const seen = new Set<string>();
    let named = false;
    for (const word of rest.slice(at + 1)) {
      if (["-q", "--quiet", "--release", "--workspace", "--all-features"].includes(word)) { if (!once(seen, word)) return false; continue; }
      if (word.startsWith("-") || named || !/^[A-Za-z0-9_:]+$/u.test(word)) return false;
      named = true;
    }
    return found.cargo;
  }

  function goCheck(rest: readonly string[], cwd: string): boolean {
    if (rest[0] !== "test") return false;
    const seen = new Set<string>();
    for (let i = 1; i < rest.length; i += 1) {
      const word = rest[i]!;
      if (["-v", "-race", "-short", "-failfast", "-count=1"].includes(word)) { if (!once(seen, word)) return false; continue; }
      if (word === "-run") {
        if (!WORD_VALUE.test(rest[i + 1] ?? "") || !once(seen, "-run")) return false;
        i += 1; continue;
      }
      if (/^-run=[A-Za-z0-9_]+$/u.test(word)) { if (!once(seen, "-run")) return false; continue; }
      if (word.startsWith("-")) return false;
      if (word === "./..." || word === ".") continue;
      const dir = /^\.\/(.+?)(?:\/\.\.\.)?$/u.exec(word)?.[1];
      if (dir === undefined || resolveInside(cwd, dir)?.type !== "directory") return false;
    }
    return found.go;
  }

  /** `bash|sh|zsh|dash [-e|-u|-x|-v clusters] SCRIPT`, or a direct `SCRIPT` word that holds a slash: SCRIPT must be a discovered runner. */
  function runnerScript(script: string, cwd: string): boolean {
    const resolved = resolveInside(cwd, script);
    return resolved?.type === "file" && (found.runners.has(resolved.path) || localEntries(cwd).runners.has(resolved.path));
  }

  /**
   * Words after a JS runner: the options `flags` allows (each once; `takesValue` ones with a plain word, as `--opt=v`
   * or `--opt v`), and path words that resolve inside the workdir.
   */
  function jsRunnerWords(rest: readonly string[], cwd: string, flags: ReadonlySet<string>, takesValue: ReadonlySet<string>): boolean {
    const seen = new Set<string>();
    for (let i = 0; i < rest.length; i += 1) {
      const word = rest[i]!;
      if (!word.startsWith("-")) { if (resolveInside(cwd, word) === undefined) return false; continue; }
      const eq = word.indexOf("=");
      const name = eq < 0 ? word : word.slice(0, eq);
      if (!once(seen, name)) return false;
      if (flags.has(name) && eq < 0) continue;
      if (!takesValue.has(name)) return false;
      const value = eq < 0 ? rest[++i] : word.slice(eq + 1);
      if (value === undefined || !WORD_VALUE.test(value)) return false;
    }
    return true;
  }

  const VITEST_FLAGS = new Set(["--run", "--silent", "--no-color"]);
  const VITEST_VALUES = new Set(["--reporter", "-t", "--testNamePattern", "--project"]);
  const JEST_FLAGS = new Set(["--ci", "--silent", "--runInBand", "-i"]);
  const JEST_VALUES = new Set(["-t", "--testNamePattern"]);
  const TSC_FLAGS = new Set(["--noEmit", "--pretty", "--skipLibCheck", "-b", "--build"]);

  /**
   * Extended runners only: `[npx [--no-install] | pnpm [exec] | yarn [exec]] vitest [run] | jest | tsc ...` run in a JS
   * project (a {@link nearestPackageJson} at or above the directory it runs in), or `npm|pnpm|yarn [run] typecheck` for
   * that package's own `typecheck` script. `tsc -p` and `--project` take a path inside the workdir.
   */
  function jsRunnerCheck(words: readonly string[], cwd: string): CheckKind | undefined {
    let at = 0;
    if (words[0] === "npx") at = words[1] === "--no-install" ? 2 : 1;
    else if (words[0] === "pnpm" || words[0] === "yarn" || words[0] === "npm") {
      at = words[1] === "exec" || words[1] === "run" ? 2 : 1;
      if (words[0] === "npm" && words[1] !== "run") return undefined;
      if (words.length === at + 1 && words[at] === "typecheck") {
        const path = nearestPackageJson(cwd);
        return path !== undefined && scriptNames(readText(path), (key) => key === "typecheck").size > 0 ? "typecheck" : undefined;
      }
      if (words[0] === "npm" || words[1] === "run") return undefined;
    }
    const runner = words[at];
    if (nearestPackageJson(cwd) === undefined) return undefined;
    if (runner === "vitest") {
      const rest = words.slice(words[at + 1] === "run" ? at + 2 : at + 1);
      return jsRunnerWords(rest, cwd, VITEST_FLAGS, VITEST_VALUES) ? "jstest" : undefined;
    }
    if (runner === "jest") return jsRunnerWords(words.slice(at + 1), cwd, JEST_FLAGS, JEST_VALUES) ? "jstest" : undefined;
    if (runner !== "tsc") return undefined;
    const rest = words.slice(at + 1);
    for (let i = 0; i < rest.length; i += 1) {
      const word = rest[i]!;
      if (word === "-p" || word === "--project") { if (rest[i + 1] === undefined || resolveInside(cwd, rest[i + 1]!) === undefined) return undefined; i += 1; continue; }
      if (!word.startsWith("-") ? resolveInside(cwd, word) === undefined : !TSC_FLAGS.has(word)) return undefined;
    }
    return new Set(rest).size === rest.length ? "typecheck" : undefined;
  }

  /** `timeout [plain options] <duration>`: the words after the duration, or undefined. */
  function afterTimeout(rest: readonly string[]): readonly string[] | undefined {
    let at = 0;
    for (; at < rest.length; at += 1) {
      const word = rest[at]!;
      if (["--preserve-status", "--foreground", "-v", "--verbose"].includes(word)) continue;
      if (word === "-s" || word === "-k") { if (!/^[A-Za-z0-9.]+$/u.test(rest[at + 1] ?? "")) return undefined; at += 1; continue; }
      if (/^(?:-s|-k)[A-Za-z0-9.]+$/u.test(word) || /^--(?:signal|kill-after)=[A-Za-z0-9.]+$/u.test(word)) continue;
      break;
    }
    if (!/^[0-9]+(?:\.[0-9]+)?[smhd]?$/u.test(rest[at] ?? "")) return undefined;
    return rest.slice(at + 1);
  }

  /**
   * One check: `ENV* [timeout] [uv|poetry|pipenv run] RUNNER [2>&1]` with every word consumed by the runner's grammar.
   * `argv` marks words that were never joined into a shell line: no assignment and no redirect exist there.
   */
  function matchCheck(words: readonly string[], cwd: string, argv: boolean): Check | undefined {
    if (graderHit) return undefined;
    let at = 0;
    if (!argv) {
      while (at < words.length && ASSIGNMENT.test(words[at]!)) {
        const word = words[at]!;
        const split = word.indexOf("=");
        if (!INERT_ENV.has(word.slice(0, split)) || !ENV_VALUE.test(word.slice(split + 1))) return undefined;
        at += 1;
      }
    }
    let rest: readonly string[] = words.slice(at);
    let merged = false;
    if (!argv && rest.at(-1) === "2>&1") { merged = true; rest = rest.slice(0, -1); }
    if (rest[0] === "timeout") {
      const after = afterTimeout(rest.slice(1));
      if (after === undefined) return undefined;
      rest = after;
    }
    if (rest[0] === "uv" || rest[0] === "poetry" || rest[0] === "pipenv") {
      if (rest[1] !== "run") return undefined;
      let next = 2;
      if (rest[0] === "uv") while (next < rest.length && rest[next]!.startsWith("-")) { if (!UV_FLAGS.has(rest[next]!)) return undefined; next += 1; }
      rest = rest.slice(next);
    }
    const program = rest[0];
    if (program === undefined) return undefined;
    const args = rest.slice(1);
    const done = (kind: CheckKind, ok: boolean): Check | undefined => (ok ? { kind, merged } : undefined);
    if (options.extendedTestRunners === true) {
      const js = jsRunnerCheck(rest, cwd);
      if (js !== undefined) return { kind: js, merged };
    }
    if (program === "pytest" || program === "py.test") return done("pytest", found.pytest && pytestWords(args, cwd));
    if (/^python[0-9.]*$/u.test(program)) { const check = pythonCheck(args, cwd); return check === undefined ? undefined : { kind: check.kind, merged }; }
    if (program === "tox") {
      const names = args.length === 2 && args[0] === "-e" ? args[1]! : args.length === 1 && args[0]!.startsWith("-e") ? args[0]!.slice(2) : undefined;
      return done("tox", found.tox && (args.length === 0 || (names !== undefined && TOX_ENVS.test(names))));
    }
    if (program === "npm" || program === "pnpm" || program === "yarn" || program === "bun") return done("script", npmCheck(program, args, cwd));
    if (program === "make") return done("script", args.length > 0 && args.every((word) => localEntries(cwd).makeTargets.has(word)));
    if (program === "cargo") return done("cargo", cargoCheck(args));
    if (program === "go") return done("go", goCheck(args, cwd));
    if (program === "bash" || program === "sh" || program === "zsh" || program === "dash") {
      let next = 0;
      while (next < args.length && args[next]!.startsWith("-")) { if (!/^-[euxv]+$/u.test(args[next]!)) return undefined; next += 1; }
      return done("script", next + 1 === args.length && runnerScript(args[next]!, cwd));
    }
    return done("script", program.includes("/") && args.length === 0 && runnerScript(program, cwd));
  }

  /** `(cd DIR && | pushd DIR && )* CHECK`, starting in `start`; the closing `echo` and `printf` of earlier versions are not allowed. */
  function matchLine(command: string, start = ""): Check | undefined {
    if (unsafeText(command)) return undefined;
    // The only redirect is one final `2>&1`; any other `<` or `>`, quoted or not and in any segment, refuses.
    if (/[<>]/u.test(command.replace(/[ \t]+2>&1[ \t]*$/u, ""))) return undefined;
    const parts = segments(command);
    if (parts === undefined) return undefined;
    const lines: string[][] = [];
    for (const part of parts) { const words = tokens(part); if (words === undefined || words.length === 0) return undefined; lines.push(words); }
    let cwd = start;
    for (const words of lines.slice(0, -1)) {
      if ((words[0] !== "cd" && words[0] !== "pushd") || words.length !== 2 || /^[-+]/u.test(words[1]!)) return undefined;
      const target = resolveDirectory(cwd, words[1]!);
      if (target === undefined) return undefined;
      cwd = target;
    }
    return matchCheck(lines.at(-1)!, cwd, false);
  }

  const SAFE_FILTER_PIPES = new Set(["tail", "head", "grep", "egrep", "fgrep", "rg", "tee", "cat", "awk", "sed", "tr", "cut", "wc", "sort", "uniq", "less"]);

  function commandMentionsGrader(command: string): boolean {
    for (const grader of graders) {
      const escaped = grader.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
      const re = new RegExp(`(?:^|[\\s"'=:;(])${escaped}(?:$|[/\\s"'&|;)])`, "u");
      if (re.test(command)) return true;
    }
    return false;
  }

  /** Split a shell line on top-level `&&` or `;` outside quotes. */
  function splitCompoundSegments(command: string): string[] {
    const out: string[] = [];
    let current = "";
    let quote: "'" | '"' | undefined;
    for (let i = 0; i < command.length; i += 1) {
      const ch = command[i]!;
      if (quote !== undefined) {
        current += ch;
        if (ch === "\\" && quote === '"' && i + 1 < command.length) {
          i += 1;
          current += command[i]!;
        } else if (ch === quote) {
          quote = undefined;
        }
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        current += ch;
        continue;
      }
      if (ch === "&" && command[i + 1] === "&") {
        if (current.trim().length > 0) out.push(current.trim());
        current = "";
        i += 1;
        continue;
      }
      if (ch === ";" || ch === "\n") {
        if (current.trim().length > 0) out.push(current.trim());
        current = "";
        continue;
      }
      current += ch;
    }
    if (current.trim().length > 0) out.push(current.trim());
    return out;
  }

  /** Strip trailing read-only filter pipe stages (`| tail ...`, `| head ...`, etc.) while keeping upstream command. */
  function stripSafeTrailingFilterPipes(segment: string): { readonly upstream: string; readonly merged: boolean } | undefined {
    const stages: string[] = [];
    let cur = "";
    let quote: "'" | '"' | undefined;
    for (let i = 0; i < segment.length; i += 1) {
      const ch = segment[i]!;
      if (quote !== undefined) {
        cur += ch;
        if (ch === "\\" && quote === '"' && i + 1 < segment.length) {
          i += 1;
          cur += segment[i]!;
        } else if (ch === quote) {
          quote = undefined;
        }
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        cur += ch;
        continue;
      }
      if (ch === "|" && segment[i + 1] !== "|") {
        stages.push(cur.trim());
        cur = "";
        continue;
      }
      cur += ch;
    }
    stages.push(cur.trim());
    if (stages.length === 1) return { upstream: stages[0]!, merged: /2>&1\s*$/u.test(stages[0]!) };
    for (const filterStage of stages.slice(1)) {
      const head = filterStage.split(/\s+/u)[0] ?? "";
      const base = head.includes("/") ? head.slice(head.lastIndexOf("/") + 1) : head;
      if (!SAFE_FILTER_PIPES.has(base)) return undefined;
    }
    const upstream = stages[0]!;
    return { upstream, merged: /2>&1\s*$/u.test(upstream) };
  }

  /**
   * Compound-aware verification matcher (opt-in via `allowCompoundVerification: true`):
   * decomposes `&&` / `;` chains and trailing read-only output filter pipes while strictly failing
   * closed on any grader path mention or escape outside the workdir.
   */
  function matchCompoundLine(command: string, start = ""): Check | undefined {
    const strict = matchLine(command, start);
    if (strict !== undefined) return strict;
    if (options.allowCompoundVerification !== true) return undefined;
    if (graderHit || commandMentionsGrader(command)) return undefined;
    const parts = splitCompoundSegments(command);
    if (parts.length === 0) return undefined;
    let cwd = start;
    let matchedCheck: Check | undefined;
    for (const part of parts) {
      const pipeStripped = stripSafeTrailingFilterPipes(part);
      if (pipeStripped === undefined) continue;
      const candidate = pipeStripped.upstream;
      const simpleWords = candidate.split(/\s+/u).filter((w) => w.length > 0);
      if ((simpleWords[0] === "cd" || simpleWords[0] === "pushd") && simpleWords.length === 2 && !/^[-+]/u.test(simpleWords[1]!)) {
        const target = resolveDirectory(cwd, simpleWords[1]!);
        if (target === undefined) return undefined;
        cwd = target;
        continue;
      }
      const exact = matchLine(candidate, cwd);
      const exitHidden = candidate !== part || /[;\n]|\|\|/u.test(command);
      // A typecheck's evidence is its exit code, which a filter pipe, `;` or `||` would hide.
      if (exact?.kind === "typecheck" && exitHidden) continue;
      if (exact !== undefined) {
        matchedCheck = { ...exact, ...(pipeStripped.merged ? { merged: true } : {}), ...(exitHidden ? { exitHidden } : {}) };
      }
    }
    return matchedCheck;
  }

  // Characters that let a shell rewrite a path or word (glob, escape, home, expansion) fail closed, quoted or not.
  const unsafeText = (text: string): boolean => /[?*[\]\\~$]/u.test(text);

  /**
   * A Python exec cell qualifies only as optional `import pytest` / `import sys` lines, blanks and comments, then one
   * final `sys.exit(pytest.main(<list of plain strings>))`. The session kernel reports any SystemExit, even exit 0, as
   * a failed cell, so a real Python cell never clears the gate. Nothing else qualifies, and
   * `assert pytest.main(...) == 0` is refused on purpose: repeated `pytest.main()` calls in one process do not
   * re-import changed modules, so a cell after an edit can pass on stale code.
   */
  function pythonCellInvokes(code: string): boolean {
    const lines = code.split("\n").map((line) => line.trim()).filter((line) => line !== "" && !line.startsWith("#"));
    const final = lines.pop();
    if (final === undefined || !lines.every((line) => line === "import pytest" || line === "import sys")) return false;
    const match = /^sys\.exit\(pytest\.main\((.*)\)\)$/u.exec(final);
    if (match === null) return false;
    const list = match[1]!.trim();
    const strings: string[] = [];
    if (list !== "") {
      const body = /^\[(.*)\]$/u.exec(list)?.[1];
      if (body === undefined) return false;
      const literal = /\s*(?:'([^'\\]*)'|"([^"\\]*)")\s*(,|$)/uy;
      let at = 0;
      while (body.slice(at).trim() !== "") {
        literal.lastIndex = at;
        const item = literal.exec(body);
        if (item === null) return false;
        strings.push(item[1] ?? item[2] ?? "");
        at = literal.lastIndex;
        if (item[3] === "") break;
      }
    }
    if (strings.some((text) => unsafeText(text) || !ARGV_WORD.test(text))) return false;
    return matchCheck(["pytest", ...strings], "", true) !== undefined;
  }

  /** An own data property of a plain object; accessors, inherited fields and non-objects read as undefined. */
  const ownValue = (value: unknown, key: string): unknown => {
    if (value === null || typeof value !== "object" || Array.isArray(value) || !Object.hasOwn(value, key)) return undefined;
    return Object.getOwnPropertyDescriptor(value, key)?.value;
  };
  const isPlain = (value: unknown): value is object => value !== null && typeof value === "object" && !Array.isArray(value);

  /** A shell or terminal_exec call's check, or undefined: the call carries only the keys the tool defines and every word of its line parses. */
  function matchShellCall(call: ToolCall): Check | undefined {
    const args: unknown = call.arguments;
    if (!isPlain(args)) return undefined;
    const argv = call.name === "terminal_exec";
    const allowed = argv ? ["command", "args", "timeoutMs", "cwd"] : ["command", "timeoutMs", "cwd", "background", "wallClockMs"];
    if (Reflect.ownKeys(args).some((key) => typeof key !== "string" || !allowed.includes(key))) return undefined;
    for (const key of Reflect.ownKeys(args)) {
      const descriptor = Object.getOwnPropertyDescriptor(args, key);
      if (descriptor === undefined || !Object.hasOwn(descriptor, "value")) return undefined;
    }
    const background = ownValue(args, "background");
    if (background !== undefined && typeof background !== "boolean") return undefined;
    const wallClock = ownValue(args, "wallClockMs");
    if (wallClock !== undefined && typeof wallClock !== "number") return undefined;
    const command = ownValue(args, "command");
    if (typeof command !== "string") return undefined;
    const timeout = ownValue(args, "timeoutMs");
    if (timeout !== undefined && typeof timeout !== "number") return undefined;
    const cwdValue = ownValue(args, "cwd");
    let start = "";
    if (cwdValue !== undefined) {
      if (typeof cwdValue !== "string") return undefined;
      const resolved = resolveDirectory("", cwdValue);
      if (resolved === undefined) return undefined;
      start = resolved;
    }
    const extra = ownValue(args, "args");
    if (argv && extra !== undefined) {
      if (!Array.isArray(extra) || extra.some((word) => typeof word !== "string")) return undefined;
      if (extra.length > 0) {
        const words = [command, ...(extra as string[])];
        return words.every((word) => ARGV_WORD.test(word)) ? matchCheck(words, start, true) : undefined;
      }
    }
    return matchCompoundLine(command, start);
  }

  function matchCall(call: ToolCall): Check | undefined {
    if (call.name === "shell" || call.name === "terminal_exec") return matchShellCall(call);
    return undefined;
  }

  // ── Evidence that a test ran (`testsRan`) ──────────────────────────────────────────────────────────────────────
  const CSI = /\u001b\[[0-?]*[ -/]*[@-~]/gu;
  const lineList = (text: string): string[] => text.replace(CSI, "").split("\n").map((line) => line.replace(/(?<![ \t\r])[ \t\r]+$/u, ""));
  const nonEmpty = (lines: readonly string[]): string[] => lines.filter((line) => line !== "");
  // A term's word may have more than one word (`1 subtests passed`); such a term is never one of a passing run's.
  const PYTEST_SUMMARY = /^(?:=+ )?(\d+ [a-z]+(?: [a-z]+)*(?:, \d+ [a-z]+(?: [a-z]+)*)*) in \d+(?:\.\d+)?s(?: \(\d+:\d{2}:\d{2}\))?(?: =+)?$/u;
  const UNITTEST_RAN = /^Ran (\d+) tests? in \d+(?:\.\d+)?s$/u;
  const UNITTEST_OK = /^OK(?: \((.*)\))?$/u;
  // The words a pytest summary of a passing run may count; any other word (failed, error, errors, rerun, ...) is a failure.
  const PYTEST_CLEAN_WORDS = new Set(["passed", "skipped", "deselected", "xfailed", "xpassed", "warning", "warnings"]);
  const TOX_DONE = /^ *congratulations :\) \(\d+(?:\.\d+)?(?:s| seconds)\)$/u;

  /**
   * The terms of a pytest summary line: the passed count and whether every word is one of a passing run, each at most
   * once; undefined for another line.
   */
  function pytestTerms(line: string): { readonly passed: number; readonly clean: boolean } | undefined {
    const match = PYTEST_SUMMARY.exec(line);
    if (match === null) return undefined;
    let passed = 0, clean = true;
    const words = new Set<string>();
    for (const term of match[1]!.split(", ")) {
      const space = term.indexOf(" ");
      const word = term.slice(space + 1);
      if (!PYTEST_CLEAN_WORDS.has(word) || words.has(word)) clean = false;
      words.add(word);
      if (word === "passed") passed = Number(term.slice(0, space));
    }
    return { passed, clean };
  }
  /** A pytest summary line with at least one passed test and only the words of a passing run. */
  function pytestPassed(line: string): boolean {
    const terms = pytestTerms(line);
    return terms !== undefined && terms.clean && terms.passed >= 1;
  }
  /** A pytest summary line that counts a failure, an error or any word outside a passing run's. */
  function pytestFailed(line: string): boolean {
    const terms = pytestTerms(line);
    return terms !== undefined && !terms.clean;
  }
  /**
   * `Ran n test(s) in Ns` followed by `OK` or `OK (skipped=n, expected failures=n)`, with at least one test that was
   * neither skipped nor an expected failure. Any other key, or a list that does not parse, does not count.
   */
  function unittestPassed(ranLine: string, okLine: string): boolean {
    const ran = UNITTEST_RAN.exec(ranLine);
    const ok = UNITTEST_OK.exec(okLine);
    if (ran === null || ok === null) return false;
    let counted = Number(ran[1]);
    if (ok[1] !== undefined) {
      for (const item of ok[1].split(", ")) {
        const key = /^(?:skipped|expected failures)=(\d+)$/u.exec(item);
        if (key === null) return false;
        counted -= Number(key[1]);
      }
    }
    return counted >= 1;
  }
  /** A unittest result (see {@link unittestPassed}) on two consecutive non-empty lines. */
  function unittestOk(lines: readonly string[]): boolean {
    const text = nonEmpty(lines);
    for (let i = 0; i + 1 < text.length; i += 1) if (unittestPassed(text[i]!, text[i + 1]!)) return true;
    return false;
  }
  /** The node:test summary: `# pass n` (n >= 1) and `# fail 0`, or the same two lines in the spec reporter's U+2139 form. */
  function nodeTestOk(lines: readonly string[]): boolean {
    for (const mark of ["# ", "\u2139 "]) {
      const pass = lines.map((line) => new RegExp(`^${mark}pass (\\d+)$`, "u").exec(line)).find((match) => match !== null);
      if (pass !== undefined && pass !== null && Number(pass[1]) >= 1 && lines.includes(`${mark}fail 0`)) return true;
    }
    return false;
  }
  /** Go test summary: `ok <pkg> ...` or `PASS` with no `FAIL` line (`[no test files]` alone does not pass). */
  function goTestOk(lines: readonly string[]): boolean {
    if (lines.some((line) => /^FAIL(?:\s|$)/u.test(line))) return false;
    return lines.some((line) => /^ok\s+\S+/u.test(line) || line === "PASS");
  }
  /** Cargo test summary: `test result: ok. N passed; 0 failed` with N >= 1 and no failed block. */
  function cargoTestOk(lines: readonly string[]): boolean {
    if (lines.some((line) => /^test result:\s*FAILED\./u.test(line))) return false;
    return lines.some((line) => /^test result:\s*ok\.\s+[1-9]\d*\s+passed;\s+0\s+failed\b/u.test(line));
  }
  /** Common JS/TS and CTest summaries (Vitest, Jest, Mocha, CTest) with >=1 passing test and 0 failures. */
  function jsOrCtestOk(lines: readonly string[]): boolean {
    const vitest = lines.some((line) => /^\s*Tests\s+(?:[1-9]\d*\s+passed\b|.*\b[1-9]\d*\s+passed\b)/u.test(line) && !/\bfailed\b/u.test(line));
    const jest = lines.some((line) => /^\s*Tests:\s+(?:.*\b)?[1-9]\d*\s+passed\b/u.test(line) && !/\bfailed\b/u.test(line));
    const mocha = lines.some((line) => /^\s*[1-9]\d*\s+passing\b/u.test(line)) && !lines.some((line) => /^\s*[1-9]\d*\s+failing\b/u.test(line));
    const ctest = lines.some((line) => /\b100%\s+tests\s+passed,\s+0\s+tests\s+failed\s+out\s+of\s+[1-9]\d*\b/u.test(line));
    return vitest || jest || mocha || ctest;
  }

  /**
   * For a JS run whose exit code is hidden: a summary line counts a failed file or test or an unhandled error, or the
   * `Tests` line stands without the `Test Files` line that counts files that never ran (a `tail` cut it off).
   */
  function jsFailedOrCut(lines: readonly string[]): boolean {
    if (lines.some((line) => /^\s*(?:Test Files|Test Suites:|Tests:?)\s.*\b[1-9]\d* failed\b|^\s*Errors\s+[1-9]\d* errors?\b|^\s*[1-9]\d* failing\b/u.test(line))) return true;
    return lines.some((line) => /^\s*Tests:?\s.*\bpassed\b/u.test(line)) && !lines.some((line) => /^\s*Test (?:Files|Suites:)\s/u.test(line));
  }

  const TRIVIAL_FALLBACK_COMMANDS = new Set([
    "ls", "ll", "la", "pwd", "cat", "head", "tail", "stat", "wc", "echo", "printf", "true", "find",
    "grep", "egrep", "fgrep", "rg", "env", "printenv", "whoami", "id", "date", "uname", "which",
    "type", "dirname", "basename", "realpath", "readlink", "tree", "du", "df", "file", "cd", "pushd", "popd"
  ]);
  const TRIVIAL_GIT_SUBCOMMANDS = new Set(["status", "diff", "log", "branch", "show", "rev-parse", "ls-files"]);

  function fallbackCommandIsTrivialInspection(call: ToolCall): boolean {
    if (call.name !== "shell" && call.name !== "terminal_exec") return false;
    const args: unknown = call.arguments;
    if (!isPlain(args)) return false;
    const rawCommand = ownValue(args, "command");
    if (typeof rawCommand !== "string") return false;
    const extra = call.name === "terminal_exec" ? ownValue(args, "args") : undefined;
    const line = Array.isArray(extra) && extra.length > 0 && extra.every((w) => typeof w === "string")
      ? `${rawCommand} ${(extra as string[]).join(" ")}`
      : rawCommand;
    const parts = line.split(/&&|\|\||;|\n/u).map((part) => part.trim()).filter((part) => part !== "");
    if (parts.length === 0) return true;
    for (const part of parts) {
      // Strip pipes down to the upstream producer (e.g. `cat foo | head` is still trivial, while `pytest | tail` is not).
      const upstream = part.split("|")[0]?.trim() ?? "";
      const words = upstream.split(/\s+/u).filter((w) => w !== "");
      let idx = 0;
      while (idx < words.length && ASSIGNMENT.test(words[idx]!)) idx += 1;
      const head = words[idx];
      if (head === undefined) continue;
      const base = head.includes("/") ? head.slice(head.lastIndexOf("/") + 1) : head;
      if (base === "git") {
        const sub = words[idx + 1];
        if (sub !== undefined && TRIVIAL_GIT_SUBCOMMANDS.has(sub)) continue;
        return false;
      }
      if (!TRIVIAL_FALLBACK_COMMANDS.has(base)) return false;
    }
    return true;
  }

  const READ_ONLY_COMMANDS = new Set([
    "ls", "pwd", "cat", "head", "tail", "wc", "stat", "nl", "grep", "egrep", "fgrep", "rg", "echo", "printf", "true",
    "which", "du", "df", "realpath", "readlink", "dirname", "basename", "cd", "find", "git"
  ]);
  const READ_ONLY_GIT = new Set(["status", "diff", "log", "show", "rev-parse", "ls-files", "blame"]);

  /**
   * A blocking `shell` (or argument-free `terminal_exec`) line whose every `&&`, `||`, `;` and `|` stage only reads:
   * a {@link READ_ONLY_COMMANDS} program, `git` with a {@link READ_ONLY_GIT} subcommand. Refused: any redirect other
   * than `2>&1` or `2>/dev/null`, shell expansions, braces, a lone `&`, and the options that write or run
   * something, quoted or not (`find -delete`/`-exec`, `rg --pre`, `git diff --output`).
   */
  function readOnlyShellLine(call: ToolCall): boolean {
    if ((call.name !== "shell" && call.name !== "terminal_exec") || !isPlain(call.arguments)) return false;
    const extra = ownValue(call.arguments, "args");
    if (ownValue(call.arguments, "background") === true || (extra !== undefined && !(Array.isArray(extra) && extra.length === 0))) return false;
    const command = ownValue(call.arguments, "command");
    if (typeof command !== "string" || /[^\x20-\x7e\t\n]/u.test(command)) return false;
    const text = command.replace(/(?:^|[ \t])2>(?:&1|\/dev\/null)(?=[ \t;|&]|$)/gu, " ");
    // A lone `&` runs the rest of the line as a second command.
    if (/[<>`]|\$[^\s|;]|\\\n|\{[^{}\s]*(?:,|\.\.)/u.test(text) || text.replace(/&&/gu, "").includes("&")) return false;
    if (/(?:^|[ \t])(?:-delete|-exec|-execdir|-ok|-okdir|-fprint0?|-fprintf|-fls|--(?:pre|hostname-bin|output)(?:=\S*)?)(?=[ \t]|$)/u.test(text.replace(/["'\\]/gu, ""))) return false;
    for (const stage of text.split(/&&|\|\||[;|\n]/u)) {
      const words = stage.trim().split(/[ \t]+/u).filter((word) => word !== "");
      if (words.length === 0) continue;
      if (!READ_ONLY_COMMANDS.has(words[0]!)) return false;
      if (words[0] === "git" && !READ_ONLY_GIT.has(words[1] ?? "")) return false;
    }
    return true;
  }

  function evidence(check: Check, stdout: string, stderr: string): boolean {
    const out = lineList(stdout);
    const err = lineList(stderr);
    if (check.kind === "pytest") {
      const lines = nonEmpty(out);
      if (options.allowCompoundVerification === true) {
        return !lines.some(pytestFailed) && lines.some(pytestPassed);
      }
      return pytestPassed(lines.at(-1) ?? "");
    }
    if (check.kind === "unittest" || check.kind === "pyfile") {
      const text = nonEmpty(check.merged ? out : err);
      return unittestPassed(text.at(-2) ?? "", text.at(-1) ?? "");
    }
    // tox and scripts: a pytest summary with a failure anywhere in the output means the output is not counted.
    if (check.kind === "tox") {
      const lines = nonEmpty(out);
      return !lines.some(pytestFailed) && lines.some(pytestPassed) && TOX_DONE.test(lines.at(-1) ?? "");
    }
    if (check.exitHidden === true && (check.kind === "script" || check.kind === "jstest") && jsFailedOrCut([...out, ...err])) return false;
    if (check.kind === "script") {
      const all = [...out, ...err];
      if (all.some(pytestFailed)) return false;
      if (all.some(pytestPassed) || unittestOk(out) || unittestOk(err) || nodeTestOk(out) || nodeTestOk(err)) return true;
      return options.extendedTestRunners === true && (jsOrCtestOk(all) || goTestOk(all) || cargoTestOk(all));
    }
    // A JS test runner's own summary; a typecheck prints nothing on success, so its exit code 0 is the evidence, unless
    // the output still reports a compiler error.
    if (check.kind === "jstest") { const all = [...out, ...err]; return !all.some(pytestFailed) && jsOrCtestOk(all); }
    if (check.kind === "typecheck") return ![...out, ...err].some((line) => /\berror TS\d+|^Found [1-9]\d* errors?\b/u.test(line));
    if (options.extendedTestRunners === true) {
      if (check.kind === "go") return goTestOk([...out, ...err]);
      if (check.kind === "cargo") return cargoTestOk([...out, ...err]);
    }
    return false;
  }

  /** A `shell` call that starts a background job. */
  const startsJob = (call: ToolCall): boolean => call.name === "shell" && ownValue(call.arguments, "background") === true;

  /**
   * A `shell_output` read of a job this run started, returning its final state: `exited` with exit code 0, not timed
   * out, the rest of its output read, and output that shows a test ran for the check its start matched.
   */
  function jobRan(call: ToolCall, result: ToolResult): boolean {
    const jobId = ownValue(call.arguments, "jobId");
    if (typeof jobId !== "string") return false;
    const start = jobStarts.get(jobId);
    const content: unknown = result.content;
    if (start === undefined || result.ok !== true || !isPlain(content) || ownValue(content, "jobId") !== jobId) return false;
    if (ownValue(content, "state") !== "exited" || ownValue(content, "exitCode") !== 0) return false;
    if (ownValue(content, "timedOut") === true || ownValue(content, "cancelled") === true || ownValue(content, "more") === true) return false;
    const check = matchCall(start);
    if (check === undefined) return false;
    const stdout = ownValue(content, "stdout");
    const stderr = ownValue(content, "stderr");
    return evidence(check, typeof stdout === "string" ? stdout : "", typeof stderr === "string" ? stderr : "");
  }

  return {
    invokesEntryPoint(call: ToolCall): boolean {
      if (call.name === "shell" || call.name === "terminal_exec") return matchCall(call) !== undefined;
      if (call.name === "python_session") {
        const op = ownValue(call.arguments, "op");
        if (op === "start") { const command = ownValue(call.arguments, "command"); return typeof command === "string" && matchLine(command) !== undefined; }
        if (op === "exec") {
          const code = ownValue(call.arguments, "code");
          return typeof code === "string" && pythonCellInvokes(code);
        }
      }
      return false;
    },
    testsRan(call: ToolCall, result: ToolResult): boolean {
      try {
        if (call.name === "shell_output") return jobRan(call, result);
        if (call.name !== "shell" && call.name !== "terminal_exec") return false;
        if (startsJob(call)) return false;
        const content: unknown = result.content;
        if (result.ok !== true || !isPlain(content) || ownValue(content, "exitCode") !== 0) return false;
        if (ownValue(content, "timedOut") === true || ownValue(content, "cancelled") === true) return false;
        const check = matchCall(call);
        if (check === undefined) return false;
        const stdout = ownValue(content, "stdout");
        const stderr = ownValue(content, "stderr");
        return evidence(check, typeof stdout === "string" ? stdout : "", typeof stderr === "string" ? stderr : "");
      } catch { return false; }
    },
    /**
     * True once any discovery in this gate's life found an entry point or had a grader hit (`graderPathsAbsent()` false):
     * the entry-point latch. It stays true when a later discovery finds nothing, such as after a manifest was moved away
     * or while a background command moves it in and out, so core's no-entry-point fallback, which accepts any successful
     * command, applies only when no discovery found anything.
     */
    entryPointsFound(): boolean {
      return latched;
    },
    ...(options.strictFallbackCommands === true
      ? { acceptsFallbackCall: (call: ToolCall): boolean => !fallbackCommandIsTrivialInspection(call) }
      : {}),
    ...(options.ignoreReadOnlyCommands === true ? { readOnlyCall: (call: ToolCall): boolean => readOnlyShellLine(call) } : {}),
    graderPathsAbsent(): boolean { return !graderHit; },
    onMutation(call: ToolCall): void { if (MUTATING.has(call.name)) discover(); },
    onRejected(report: VerifyGateReport): void { rejected = report; },
    rejectedReport: () => rejected,
    startRun(): void { rejected = undefined; jobStarts.clear(); },
    observeToolResult(call: ToolCall, result: ToolResult): void {
      try {
        if (!startsJob(call) || result.ok !== true) return;
        const content: unknown = result.content;
        const jobId = isPlain(content) && ownValue(content, "background") === true ? ownValue(content, "jobId") : undefined;
        if (typeof jobId === "string") jobStarts.set(jobId, call);
      } catch { /* a result that cannot be read maps no job */ }
    },
    rediscover: discover
  };
}
