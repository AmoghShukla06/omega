/**
 * THE TERMINAL IS NOT ALLOWED TO BE BLANK WHILE OMEGA STARTS (GATE-CT-004).
 *
 * `omega chat` painted nothing at all from process start until the whole UI appeared at once:
 * 3.4s, 1.8s and 1.6s of blank terminal across the gate verifier's three attempts, and about a
 * second on a warm cache here. Nothing was broken — the operator simply could not tell a slow start
 * from a hung one, which is the only question a blank terminal ever raises.
 *
 * WHY IT HAS TO LIVE HERE, WITH NO IMPORTS.
 *
 * Roughly a second of that window is the ESM import graph of `index.js` itself: it statically pulls
 * in the entire CLI world (@omega/bench included) before one line of `main()` runs. No code inside
 * `main()` can report elapsed time it has already spent waiting for. ES modules evaluate a parent's
 * dependencies depth-first in import order, so a module imported FIRST by `index.ts` — and importing
 * nothing itself — runs before the heavy graph is evaluated. That is this module, and that is why it
 * has no import statements: any dependency would be loaded before it could speak.
 *
 * WHAT IT PROMISES.
 *
 * It reports elapsed time and nothing else. It never claims progress it cannot observe, never shows
 * a percentage, and never says a stage name it has not reached. It writes to stderr so it cannot
 * corrupt stdout for a consumer reading a receipt, only when both streams are a TTY, and it erases
 * its own line before anything else prints — including before Ink takes the screen.
 */

/** How often the elapsed figure is repainted. The line must visibly change between samples. */
const TICK_MS = 100;

/**
 * The first paint carries NO number.
 *
 * It is written synchronously, before the CLI graph is loaded, and Node's module loader does not
 * yield to the event loop while it works — so nothing can repaint for the next few hundred
 * milliseconds. A `0.0s` printed there would sit frozen and wrong for the whole load, which is the
 * same stale figure this surface exists to avoid. Words are honest while the loop is blocked; the
 * figure appears with the first tick, already showing the true elapsed time, and climbs from there.
 */
const FIRST_PAINT = "  starting Omega…";

/** Erase from the cursor to the end of the line, and return to its start. */
const CLEAR_LINE = "\r\u001B[2K";

/** Elapsed time, in tenths, so the figure changes on every tick. */
export function formatStartupProgressLine(elapsedMs: number): string {
  const seconds = Math.max(0, elapsedMs) / 1000;
  return `${FIRST_PAINT} ${seconds.toFixed(1)}s`;
}

/**
 * Should this invocation show the indicator?
 *
 * Only an interactive `omega chat` on a real terminal. A piped or redirected run, a `--json` run and
 * a `--help` run all produce output a machine or a pager reads, and a progress line has no business
 * in any of them. `OMEGA_STARTUP_PROGRESS=0` turns it off everywhere.
 */
export function shouldShowStartupProgress(input: {
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stdoutIsTty: boolean;
  readonly stderrIsTty: boolean;
}): boolean {
  if (!input.stdoutIsTty || !input.stderrIsTty) return false;
  if (input.env.OMEGA_STARTUP_PROGRESS === "0") return false;
  const args = input.argv.slice(2);
  if (args[0] !== "chat") return false;
  return !args.some((arg) => arg === "--json" || arg === "--help" || arg === "-h");
}

let timer: ReturnType<typeof setInterval> | undefined;
let startedAt = 0;
let painted = false;
let restoreStdoutWrite: (() => void) | undefined;
/**
 * The stderr writer in place when the indicator started. The bin wraps stderr later with its secret
 * masker, which holds back the last bytes of each write; through it, the final erase stayed half
 * written ("\r\u001b[") on screen and a bare "2K" printed at exit. These lines carry no secret.
 */
let writeStderr: (text: string) => void = (text) => { process.stderr.write(text); };

/**
 * Begin reporting elapsed time. Idempotent, and safe to call when there is no terminal: the caller's
 * guard decides, this only does what it is told.
 */
export function startStartupProgress(
  // Back-dated to PROCESS LAUNCH, not to this call: `performance.now()` is milliseconds since the
  // process started, so the figure counts the loader time the operator actually waited through.
  startedAtMs: number = Date.now() - performance.now()
): void {
  if (timer !== undefined) return;
  startedAt = startedAtMs;
  painted = true;
  const stderrWrite = process.stderr.write;
  writeStderr = (text) => { stderrWrite.call(process.stderr, text); };
  armOutputGuard();
  // Synchronously, before anything heavy is loaded: the terminal is never blank.
  writeStderr(`${CLEAR_LINE}${FIRST_PAINT}`);
  // Covers the phase AFTER the loader, once the event loop is alive again (provider, session,
  // memory, trust). During the loader itself nothing fires; see paintStartupProgress.
  timer = setInterval(() => {
    writeStderr(`${CLEAR_LINE}${formatStartupProgressLine(Date.now() - startedAt)}`);
  }, TICK_MS);
  // The indicator must never be the reason a process stays alive.
  timer.unref?.();
}

/**
 * Paint the elapsed figure NOW, synchronously (GATE-CT-014).
 *
 * The interval below cannot help during module loading: measured on this build, a timer armed before
 * the graph loads records ZERO ticks across the whole phase, and chunking the load into three
 * separate dynamic imports does not change that — Node's loader starves the timer phase outright.
 *
 * What the loader does leave is the instant between one chunk and the next, when the main thread is
 * running the bootstrap's own code. That is when this is called. It is the only moment in the whole
 * loading phase at which anything can be written, so the figure that reaches the operator's terminal
 * gets there this way, not from the timer.
 *
 * No-op when the indicator is not running, so callers need no guard of their own.
 */
export function paintStartupProgress(): void {
  if (timer === undefined) return;
  painted = true;
  writeStderr(`${CLEAR_LINE}${formatStartupProgressLine(Date.now() - startedAt)}`);
}

/** Erase the line and stop. Idempotent; safe to call from an exit handler. */
export function stopStartupProgress(): void {
  if (timer === undefined) return;
  clearInterval(timer);
  timer = undefined;
  if (painted) {
    writeStderr(CLEAR_LINE);
    painted = false;
  }
  restoreStdoutWrite?.();
  restoreStdoutWrite = undefined;
}

/**
 * Whatever prints first wins the terminal.
 *
 * The indicator cannot know which command path will produce output — a help screen, a receipt, or
 * Ink taking the whole screen — so instead of predicting, it stands down the instant anything else
 * writes to stdout or stderr. Our own writes use the writer captured at start, so this never re-enters.
 */
function armOutputGuard(): void {
  // Keep the ORIGINAL reference, not a bound copy: restoring a bound copy would leave the stream
  // permanently wrapped, so a later reader could not tell the guard had ever been installed.
  const original = process.stdout.write;
  const guard = ((...args: unknown[]) => {
    stopStartupProgress();
    return (original as (...rest: unknown[]) => boolean).apply(process.stdout, args);
  }) as typeof process.stdout.write; process.stdout.write = guard;
  // Another stderr line (a launch refusal or notice) erases the indicator first instead of being
  // glued after its elapsed figure. Our own writes go through writeStderr, past this guard.
  const originalStderr = process.stderr.write;
  const stderrGuard = ((...args: unknown[]) => {
    stopStartupProgress();
    return (originalStderr as (...rest: unknown[]) => boolean).apply(process.stderr, args);
  }) as typeof process.stderr.write; process.stderr.write = stderrGuard;
  restoreStdoutWrite = () => {
    if (process.stdout.write === guard) process.stdout.write = original; // fw107b r26: never over a later wrapper (the output mask)
    if (process.stderr.write === stderrGuard) process.stderr.write = originalStderr;
  };
}

if (
  shouldShowStartupProgress({
    argv: process.argv,
    env: process.env,
    stdoutIsTty: process.stdout.isTTY === true,
    stderrIsTty: process.stderr.isTTY === true
  })
) {
  startStartupProgress();
  process.once("exit", stopStartupProgress);
}
