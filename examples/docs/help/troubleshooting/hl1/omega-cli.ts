/**
 * Plumbing for the troubleshooting pages' CLI transcripts; the pages show what it prints, not this
 * file.
 *
 * A session runs the BUILT CLI of this checkout (`packages/cli/dist/index.js`) the way a new user
 * would: a fresh home directory and a fresh project directory, no model credentials, no update check
 * and no models.dev refresh (so the CLI makes no network call), no colour.
 *
 * The transcript replaces what differs between machines with placeholders, so CI can compare it line
 * by line: the session's home directory becomes `~`, its project directory `.`, the Node.js version
 * `v<version>`, a loopback server's port `<port>`, and the random part of a stored provider account's
 * id `<id>` (`acct_ollama_<id>`). `omega doctor`'s host sandbox row, which appears only on a machine that cannot
 * confine chat's shell (stock Ubuntu 24.04, say), is left out, with the footer and `--json` summary it adds to, so a page
 * shows the same doctor output wherever it is rendered (packages/cli/src/doctor/host-sandbox.test.ts pins that row).
 * Its browser tools row, which says what this machine has for the browser tools, reads `<readiness>`
 * (packages/cli/src/doctor/browser-check.test.ts pins the row's text).
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REPO = fileURLToPath(new URL("../../../../../", import.meta.url));
export const OMEGA_CLI = path.join(REPO, "packages", "cli", "dist", "index.js");

const SAFE_ARG = /^[A-Za-z0-9_@%+=:,./{}-]+$/;
const NODE_VERSION = /\bv\d+\.\d+\.\d+\b/g;
const LOOPBACK_PORT = /127\.0\.0\.1:\d+/g;
const ACCOUNT_ID = /\b(acct_[A-Za-z0-9]+_)[0-9a-f]{8}\b/g;
const BROWSER_ROW = /^( {4}✓ browser tools · ).+$/gmu;

export interface CliRun {
  readonly args: readonly string[];
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface RunOptions {
  /** Run without adding the command to the transcript (setup the page describes in prose). */
  readonly hidden?: boolean;
  /** Extra environment variables for this command only; the transcript shows them before `omega`. */
  readonly env?: Readonly<Record<string, string>>;
  /** Environment variables the command gets but the transcript does not show (test plumbing). */
  readonly hiddenEnv?: Readonly<Record<string, string>>;
  /** Show only what the command wrote to stderr, such as a one-line notice under a chat banner. */
  readonly stderrOnly?: boolean;
  /** Show only the first `n` lines of the output, then `…`. */
  readonly headLines?: number;
  /** Show only the output lines that match; each run of hidden lines becomes one `  …` line. */
  readonly only?: RegExp;
}

const WIDTH = 88;

/**
 * A preload (`node --import`) for commands that run with a placeholder cloud credential: every fetch
 * fails at once and says so on stderr, so no request can leave the machine, and a transcript whose
 * command tried one shows the line and fails its test.
 */
const NO_NETWORK_PRELOAD = `globalThis.fetch = async (input) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  process.stderr.write(\`[no-network] blocked fetch \${url}\\n\`);
  throw new TypeError("fetch blocked by the transcript's no-network preload");
};
// Marked as a test's stand-in, so a model provider built with no \`fetch\` is blocked by it too.
Object.defineProperty(globalThis.fetch, Symbol.for("omega.testing.fetch"), { value: true });
`;

/** Break a long command before its flags, with `\` continuations, so it reads without scrolling. */
export function wrapCommand(words: readonly string[], prefix = "$ "): string[] {
  // A flag and its value move together, so a line never ends between `--spec` and its file.
  const units: string[] = [];
  for (const word of words) {
    const last = units.length - 1;
    if (last >= 0 && !word.startsWith("--") && units[last]!.startsWith("--") && !units[last]!.includes(" ")) {
      units[last] = `${units[last]} ${word}`;
    } else {
      units.push(word);
    }
  }
  const lines: string[] = [];
  let current = prefix + (units[0] ?? "");
  for (const unit of units.slice(1)) {
    const next = `${current} ${unit}`;
    if (next.length > WIDTH && (unit.startsWith("--") || unit === "omega")) {
      lines.push(`${current} \\`);
      current = `    ${unit}`;
    } else {
      current = next;
    }
  }
  lines.push(current);
  return lines;
}

/** Quote one argument the way a reader would type it in a POSIX shell. */
export function shellQuote(arg: string): string {
  if (SAFE_ARG.test(arg)) return arg;
  if (!/["$`\\!]/.test(arg)) return `"${arg}"`;
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

export class CliSession {
  /** The session's home directory (`HOME`). */
  readonly home: string;
  /** The session's project directory, where every command runs. */
  readonly project: string;
  readonly runs: CliRun[] = [];
  private readonly root: string;
  private readonly lines: string[] = [];

  constructor() {
    this.root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-troubleshooting-")));
    this.home = path.join(this.root, "home");
    this.project = path.join(this.root, "project");
    mkdirSync(this.home, { recursive: true });
    mkdirSync(this.project, { recursive: true });
  }

  /** Replace the session's directories and the Node.js version with placeholders. */
  normalize(text: string): string {
    const swap = (value: string, from: string, to: string) => value.split(from).join(to);
    let out = text;
    for (const dir of [this.home, this.project]) {
      const placeholder = dir === this.home ? "~" : ".";
      out = swap(out, dir, placeholder);
      // macOS reports /private/var/... and /var/... for the same temporary directory.
      if (dir.startsWith("/private/")) out = swap(out, dir.slice("/private".length), placeholder);
    }
    return out
      .replace(NODE_VERSION, "v<version>")
      .replace(LOOPBACK_PORT, "127.0.0.1:<port>")
      .replace(ACCOUNT_ID, "$1<id>")
      .replace(BROWSER_ROW, "$1<readiness>");
  }

  private env(extra: Readonly<Record<string, string>> = {}): Record<string, string> {
    return {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: this.home,
      OMEGA_NO_UPDATE_CHECK: "1",
      OMEGA_OFFLINE: "1",
      NO_COLOR: "1",
      NODE_NO_WARNINGS: "1",
      TERM: "dumb",
      ...extra
    };
  }

  /** Run `omega <args>` in the project directory. */
  run(args: readonly string[], options: RunOptions = {}): CliRun {
    const result = spawnSync(process.execPath, [OMEGA_CLI, ...args], {
      cwd: this.project,
      input: "",
      encoding: "utf8",
      timeout: 60_000,
      env: this.env({ ...options.env, ...options.hiddenEnv })
    });
    return this.record({ args, status: result.status ?? 1, stdout: withoutHostSandboxRow(args, result.stdout ?? ""), stderr: result.stderr ?? "" }, options);
  }

  /**
   * Run `omega <args>` without blocking this process, for a command that talks to a server this
   * process serves (a loopback model endpoint, say).
   */
  async runAsync(args: readonly string[], options: RunOptions = {}): Promise<CliRun> {
    const env = this.env({ ...options.env, ...options.hiddenEnv });
    const child = spawn(process.execPath, [OMEGA_CLI, ...args], { cwd: this.project, env });
    child.stdin.end();
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    const status = await new Promise<number>((resolve) => child.on("close", (code) => resolve(code ?? 1)));
    return this.record({ args, status, stdout: withoutHostSandboxRow(args, stdout), stderr }, options);
  }

  private record(run: CliRun, options: RunOptions): CliRun {
    const { args } = run;
    this.runs.push(run);
    if (options.hidden === true) return run;
    const env = Object.entries(options.env ?? {}).map(([key, value]) => `${key}=${this.normalize(shellQuote(value))}`);
    if (this.lines.length > 0) this.lines.push("");
    this.lines.push(...wrapCommand([...env, "omega", ...args.map((arg) => this.normalize(shellQuote(arg)))]));
    const shown = options.stderrOnly === true ? run.stderr : `${run.stdout}${run.stderr}`;
    let output = this.normalize(shown).replace(/\n+$/, "").split("\n");
    if (options.headLines !== undefined && output.length > options.headLines) {
      output = [...output.slice(0, options.headLines), "…"];
    }
    if (options.only !== undefined) {
      const only = options.only;
      output = output.reduce<string[]>((kept, line) => {
        if (only.test(line)) kept.push(line);
        else if (kept.at(-1) !== "  …") kept.push("  …");
        return kept;
      }, []);
    }
    if (output.join("").length > 0) this.lines.push(...output);
    if (run.status !== 0) this.lines.push(`(exit status ${run.status})`);
    return run;
  }

  /**
   * Environment for `hiddenEnv` that preloads a script making every fetch fail and say so on stderr,
   * so the command cannot reach the network.
   */
  noNetwork(): Record<string, string> {
    const file = path.join(this.root, "no-network.mjs");
    writeFileSync(file, NO_NETWORK_PRELOAD);
    return { NODE_OPTIONS: `--import ${file}` };
  }

  /** Write a file relative to the project directory (`~/…` writes under the home directory). */
  writeFile(name: string, text: string): string {
    const file = name.startsWith("~/") ? path.join(this.home, name.slice(2)) : path.join(this.project, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
    return file;
  }

  /** Add `$ cat <name>` and the file's text to the transcript. */
  showFile(name: string): string {
    const file = name.startsWith("~/") ? path.join(this.home, name.slice(2)) : path.join(this.project, name);
    const text = readFileSync(file, "utf8");
    if (this.lines.length > 0) this.lines.push("");
    this.lines.push(`$ cat ${name}`, ...this.normalize(text).replace(/\n+$/, "").split("\n"));
    return text;
  }

  /** Add a line of the page's own commentary to the transcript, such as what a written file holds. */
  note(text: string): void {
    if (this.lines.length > 0) this.lines.push("");
    this.lines.push(...this.normalize(text).split("\n"));
  }

  /** The transcript so far: commands, their output, and the exit status of any that failed. */
  get transcript(): string {
    return this.lines.join("\n");
  }

  dispose(): void {
    rmSync(this.root, { recursive: true, force: true });
  }
}

export async function main() {
  const cli = new CliSession();
  try {
    cli.run(["--version"]);
    return { transcript: cli.transcript, runs: cli.runs };
  } finally {
    cli.dispose();
  }
}

if (process.argv[1] === import.meta.filename) console.log((await main()).transcript);

/** The id and label of `omega doctor`'s host sandbox row (packages/cli/src/doctor/sandbox-command.ts). */
const HOST_SANDBOX_ID = "host-sandbox";
const HOST_SANDBOX_LABEL = "shell sandbox";

/**
 * `omega doctor` output (rows, footer, or `--json`) without the host sandbox row and its count; anything else unchanged.
 * Exported for omega-cli.test.ts.
 */
export function withoutHostSandboxRow(args: readonly string[], stdout: string): string {
  if (args[0] !== "doctor" || args.includes("sandbox") || args.includes("--server")) return stdout;
  if (args.includes("--json")) {
    let report: { summary?: Record<string, number>; checks?: { id?: string; status?: string }[] };
    try { report = JSON.parse(stdout) as typeof report; } catch { return stdout; }
    const row = report.checks?.find((check) => check.id === HOST_SANDBOX_ID);
    if (row === undefined || report.summary === undefined || typeof row.status !== "string") return stdout;
    const summary = { ...report.summary, [row.status]: (report.summary[row.status] ?? 1) - 1 };
    return `${JSON.stringify({ ...report, summary, checks: report.checks!.filter((check) => check !== row) })}\n`;
  }
  const lines = stdout.split("\n");
  const kept = lines.filter((line) => !line.startsWith(`    ▲ ${HOST_SANDBOX_LABEL} · `));
  if (kept.length === lines.length) return stdout;
  // With no warning left, the footer is the one the CLI prints for a run with no warnings: the unverified-key line
  // when the AI connection row found a key it did not check with the vendor, else "✓ all good"
  // (packages/cli/src/doctor/doctor-command.ts, runDoctorCommand).
  const unverified = kept.some((line) => /^ +✓ AI connection · .*not checked/u.test(line));
  const clean = unverified ? "✓ local checks passed (API key unverified — run `omega doctor --online` to verify)" : "✓ all good";
  return kept.map((line) => {
    const footer = /^( +)▲ \d+ warnings?: (.*)\.( Next: .*)?$/u.exec(line);
    if (footer === null) return line;
    const names = footer[2]!.split(", ").filter((name) => name !== HOST_SANDBOX_LABEL);
    if (names.length === 0) return `${footer[1]}${clean}`;
    return `${footer[1]}▲ ${names.length} warning${names.length === 1 ? "" : "s"}: ${names.join(", ")}.${footer[3] ?? ""}`;
  }).join("\n");
}
