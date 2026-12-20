#!/usr/bin/env node
/**
 * THE BIN, AND ONLY THE BIN (GATE-CT-004).
 *
 * This file exists to be small. Everything the CLI does lives in `cli-main.ts`; the only reason
 * that content is not here is that ES modules give a static import graph no chance to speak.
 *
 * Measured on this build: 484ms of `omega chat` elapses inside Node's module loader, resolving and
 * compiling roughly a thousand modules, BEFORE the body of any module runs. A timer cannot cover it
 * either — the loader never yields to the event loop, so a `setInterval` armed beforehand records
 * zero ticks across the whole phase. Both facts are reproducible probes, not guesses.
 *
 * So the entry has to be a file whose own graph is trivial: it imports the progress line (which
 * imports nothing), puts text on the terminal, and only then pulls in the CLI with a dynamic import.
 * The terminal is never blank; the elapsed figure appears and climbs as soon as the loop is alive.
 *
 * Keep this file dependency-free apart from Node builtins. A static import added here is loaded
 * before the operator sees anything, which is the defect this shape exists to prevent.
 */
import "./quiet-sqlite-warning.js";
import "./startup-progress.js";
import { paintStartupProgress } from "./startup-progress.js";
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
if (isMainModule()) process.title = "omega"; // ps and terminal tabs read omega, not node (a host importing this keeps its name)
/**
 * `omega --version` and `omega -v`, answered here, before the CLI's module graph loads (#12848, startup slice 1).
 *
 * The full path spent about 2 s (rig, Linux, node 22.18) resolving and loading roughly 2,800 modules to print one line.
 * This answers the same bytes with the same exit code from the bin's own builtins-only graph. Only that exact argv
 * (one argument, `--version` or `-v`) is answered; `omega version`, a second argument, and every other command go
 * through cli-main as before. The full path is also kept whenever it would differ in more than speed:
 *  - foreign code is in the process (any node flag, so `--import`/`--require` preloads, or a non-empty NODE_OPTIONS):
 *    the P-POLL freeze and the exit-time output mask exist for such code, and stay in force for it;
 *  - OMEGA_ALLOW_INTRINSIC_MUTATION is set to anything but empty or 0: the full path writes its warning or notice.
 * Nothing else on that path writes for `--version`: no argv is parsed and no store is read (echo-boundary-mask r17).
 */
const VERSION_ONLY = isMainModule() && answersVersionOnly();
if (VERSION_ONLY) process.stdout.write(`${binVersion()}\n`);

/**
 * Standalone commands whose handlers need neither `@omega/core` nor `cli-main.js` (startup slice 3).
 * Dispatched through `cli-fast-dispatch.js` (which freezes JS built-in prototypes and masks stderr
 * secrets before touching argv/fs) only when no foreign preload (`execArgv`/`NODE_OPTIONS`) or
 * `OMEGA_ALLOW_INTRINSIC_MUTATION` override is active. Top-level `--help`/`-h`/`help` and
 * `auth status [--json]` also execute via `startup-fast-path.js` without loading `@omega/core`.
 */
const FAST_STANDALONE_COMMANDS: ReadonlySet<string> = new Set([
  "theme",
  "migrate",
  "subscribe",
  "logout",
  "whoami",
  "credits",
  "auth",
  "login",
  "features",
  "feature",
  "model",
  "models",
  "chat"
]);

let FAST_HANDLED = false;
if (!VERSION_ONLY && isMainModule() && canUseFastStandalonePath()) {
  try {
    const { tryRunFastCommand } = await import("./cli-fast-dispatch.js");
    FAST_HANDLED = await tryRunFastCommand(process.argv.slice(2));
  } catch (error) {
    // Isolated bin-only layout without sibling cli-fast-dispatch.js falls through to cli-main.js.
    if ((error as NodeJS.ErrnoException | undefined)?.code !== "ERR_MODULE_NOT_FOUND") {
      const msg = error instanceof Error ? error.message : String(error);
      if (process.argv.slice(2).includes("--json")) {
        process.stdout.write(`${JSON.stringify({ ok: false, error: msg })}\n`);
      } else {
        process.stderr.write(`${msg}\n`);
      }
      process.exitCode = 1;
      FAST_HANDLED = true;
    }
  }
}

/**
 * The CLI's two heaviest subgraphs, loaded ahead of the entry so the terminal gets a turn between
 * them (GATE-CT-014).
 *
 * WHAT loads is unchanged (`cli-main.js` imports core; a command in BENCH_COMMANDS imports bench; the module cache makes the later visit free); WHEN
 * the bootstrap is on the stack changes, the only moment anything can be written while loading (a
 * timer armed before records zero ticks, measured). Painting at these boundaries puts a rising figure
 * on screen (~0.3s, ~0.34s, ~0.5s here). A failure to pre-warm is ignored: `cli-main.js` reports it.
 *
 * Each specifier is a literal in its own `import()`, never a variable: a variable left a bare
 * `@omega/...` import in the bundle, resolved from the user's node_modules, where the npm `@omega`
 * scope's owner (a third party) ran on every command. The bundle empties both (runtime-imports.mjs).
 */
const PREWARM: ReadonlyArray<() => Promise<unknown>> = [() => import("@omega/core"), () => import("@omega/bench")];

/**
 * The commands whose modules load @omega/bench (#12848, startup slice 2). cli-main no longer imports bench statically:
 * bench, chat (its tool runtime), code-worker, agents and Studio (through the agent harness) load it when they run, so only
 * they pre-warm it. Every other command, and every help page cli-main answers itself, skips that load; it pre-warms core
 * alone. A command missing here loads the same modules, only with one painted boundary fewer.
 */
const BENCH_COMMANDS: ReadonlySet<string> = new Set(["bench", "code-worker", "codeworker", "coder", "agents", "dev", "studio", "serve", "web", "web-chat", "gui", "personal", "capability-packs", "skillpacks", "completions", "completion", "delegated-work", "hub"]); // best effort: a miss only skips the pre-warm (lens #14872 P3-3)

const SKIP_CLI_MAIN = VERSION_ONLY || FAST_HANDLED || (await runAsTelemetryFlusher());

if (!SKIP_CLI_MAIN) {
  const args = process.argv.slice(2);
  const command = args[0] ?? "";
  const askingHelp = args.includes("--help") || args.includes("-h") || command === "help" || command === "";
  for (const [index, load] of PREWARM.entries()) {
    if (index === 1 && (!BENCH_COMMANDS.has(command) || askingHelp)) continue;
    try {
      await load();
    } catch { /* the real import below reports what actually went wrong */ }
    paintStartupProgress();
  }
}

// Undefined only on the fast paths, where this module is the running bin, has completed its command and loads
// nothing more: every use of `cli` below is behind the same check, and nothing reads a running bin's own exports (the
// `?.` keeps them undefined there instead of throwing). Typed as the module so the emitted export types are unchanged.
const cli = (SKIP_CLI_MAIN ? undefined : await import("./cli-main.js")) as typeof import("./cli-main.js");
if (!SKIP_CLI_MAIN) paintStartupProgress();

// Freeze the built-in prototypes (P-POLL ruling 51): cli-main's static graph has loaded, and nothing has parsed argv
// or read a file, stdin or a request yet. The heavy families (chat, Studio, harness, bench, deploy, doctor, gateway) are
// dynamic imports in main() (#12848, startup slice 2), so their module bodies evaluate after the freeze. OMEGA_ALLOW_INTRINSIC_MUTATION=1 skips it, with a warning on stderr. Importing
// this module as a library (`main`, `bench`, ...) freezes nothing.
if (!SKIP_CLI_MAIN && isMainModule()) cli.hardenOmegaEntryPoint({ entry: "omega" });

export const main = cli?.embeddedMain;
export const bench = cli?.bench;
export const delegatedWork = cli?.delegatedWork;
export const createProvider = cli?.createProvider;
export const subagentCommand = cli?.subagentCommand;
export const subagent = cli?.subagent;
export const agentMailbox = cli?.agentMailbox;

/** True for exactly `omega --version` or `omega -v` when the full path would print nothing else (see VERSION_ONLY). */
function answersVersionOnly(): boolean {
  const args = process.argv.slice(2);
  if (args.length !== 1 || (args[0] !== "--version" && args[0] !== "-v")) {
    return false;
  }
  if (process.execArgv.length > 0 || (ownEnv("NODE_OPTIONS") ?? "") !== "") {
    return false;
  }
  const mutation = (Object.hasOwn(process.env, "OMEGA_ALLOW_INTRINSIC_MUTATION") ? process.env["OMEGA_ALLOW_INTRINSIC_MUTATION"] : undefined) ?? "";
  return mutation === "" || mutation === "0";
}

/** True when the fast standalone path may run (no foreign preload and no intrinsic-mutation opt-out). */
function canUseFastStandalonePath(): boolean {
  const args = process.argv.slice(2);
  const command = args[0] ?? "";
  const isTopLevelHelp = args.length === 1 && (command === "--help" || command === "-h" || command === "help");
  if (!isTopLevelHelp && !FAST_STANDALONE_COMMANDS.has(command)) {
    return false;
  }
  if (process.execArgv.length > 0 || (ownEnv("NODE_OPTIONS") ?? "") !== "") {
    return false;
  }
  const mutation = (Object.hasOwn(process.env, "OMEGA_ALLOW_INTRINSIC_MUTATION") ? process.env["OMEGA_ALLOW_INTRINSIC_MUTATION"] : undefined) ?? "";
  return mutation === "" || mutation === "0";
}

function ownEnv(name: string): string | undefined {
  return Object.hasOwn(process.env, name) ? process.env[name] : undefined;
}

/**
 * This build's version, read as `cliVersion()` (cli-version.ts) reads it: the `version` of the package.json beside or above
 * the code, else "0.0.0-dev". The bin looks in its own folder first, then its parent, so it reads the file cliVersion() reads
 * in both layouts: in the workspace build cli-main.js sits beside index.js in dist/, which has no package.json, so both
 * read dist/../package.json; in the bundle the entry (omega.mjs) sits beside the release-stamped package.json and
 * cli-main one folder down in chunks/, so both read the entry's own folder's package.json.
 */
function binVersion(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const candidate of [path.join(here, "package.json"), path.join(here, "..", "package.json")]) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(candidate, "utf8"));
      const version = typeof parsed === "object" && parsed !== null && Object.hasOwn(parsed, "version") ? (parsed as { readonly version: unknown }).version : undefined;
      if (typeof version === "string" && version.length > 0) {
        return version;
      }
    } catch {
      // try the next candidate
    }
  }
  return "0.0.0-dev";
}

function isMainModule(): boolean {
  const entrypoint = process.argv[1];
  if (entrypoint === undefined) {
    return false;
  }
  const modulePath = fileURLToPath(import.meta.url);
  try {
    return realpathSync(entrypoint) === realpathSync(modulePath);
  } catch {
    return path.resolve(entrypoint) === modulePath;
  }
}

if (!SKIP_CLI_MAIN && isMainModule()) {
  cli.runMainUntilExit().catch((error: unknown) => {
    cli.writeStderrUnmasked(`${error instanceof Error ? error.message : String(error)}\n${cli.boundaryRefusalDetailLines(error)}`);
    process.exitCode = 1;
  });
}

// A reader that closes the pipe early (`omega help --internal | head -2`) ends the command quietly, as other CLIs
// do; Node printed an unhandled `write EPIPE` stack trace. Registered in the tick that calls `runMain()`, before
// any of its writes can fail (a stream reports a write error on a later tick).
const TUI_WRITE_ERROR_GUARD_MARKER = Symbol.for("omega.tui.writeErrorGuardActive");
const tuiWriteErrorGuardActive = (stream: object): boolean =>
  (stream as { readonly [key: symbol]: unknown })[TUI_WRITE_ERROR_GUARD_MARKER] === true;

if (isMainModule()) {
  process.stdout.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code !== "EPIPE") {
      if (tuiWriteErrorGuardActive(process.stdout) && (error.code === "EIO" || error.code === "EBADF")) return;
      throw error;
    }
    process.exit(typeof process.exitCode === "number" ? process.exitCode : 0);
  });
  // stderr carries diagnostics, not the command's result. When its reader is gone (a parent that closed the pipe),
  // the command still finishes and exits with its own code; Node crashed on the unhandled `write EPIPE` instead and
  // exited 1. Later writes to the closed stream report nothing. Any other stream error still throws.
  process.stderr.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code !== "EPIPE") {
      if (tuiWriteErrorGuardActive(process.stderr) && (error.code === "EIO" || error.code === "EBADF")) return;
      throw error;
    }
  });
}

/**
 * The detached telemetry flusher (telemetry/detached-flush.ts, TELEMETRY_FLUSH_ARG): this program, started again by
 * the telemetry client at exit with one hidden argument. It sends the queued events and exits, loading only the
 * telemetry modules: no command runs, nothing is written to the terminal, and cli-main never loads. Defined last so
 * the line numbers above are unchanged.
 */
async function runAsTelemetryFlusher(): Promise<boolean> {
  if (!isMainModule() || process.argv.length !== 3 || process.argv[2] !== "--omega-internal-telemetry-flush") return false;
  const { telemetryFlushChildMain } = await import("./telemetry/detached-flush.js");
  await telemetryFlushChildMain();
  return true;
}
