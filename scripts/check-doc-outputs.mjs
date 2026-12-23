#!/usr/bin/env node
/**
 * Expected-output gate: a page that shows what a command prints must show what it prints today.
 *
 * A page marks an output block with a marker on the line before a `text` or `console` fence (blank
 * lines between them are allowed):
 *
 *     <!-- output-of: node packages/cli/dist/index.js --version -->
 *     ```text
 *     0.1.0
 *     ```
 *
 * Marker grammar: `<!-- output-of: <command> [cwd=<repo-relative dir>] [timeout=<seconds>] [requires=mount-namespace] -->`.
 * The attributes are optional whitespace-separated tokens at the END of the marker, in any order;
 * they are stripped from the right, and everything before them is the command, verbatim. So a
 * command cannot itself end in a literal `cwd=…`, `timeout=…` or `requires=…` argument. The command
 * cannot contain `-->` (it would end the HTML comment). One marker per fence.
 *
 * Host requirement. `requires=mount-namespace` marks output that holds only where chat's own shell
 * gets its Linux mount namespace (without it no command runs unasked, so a low-risk
 * command the page shows running on its own is held instead). On a Linux host where the product's
 * probe (scripts/lib/chat-shell-host.mjs) cannot make that namespace, such as Ubuntu 24.04 with
 * `kernel.apparmor_restrict_unprivileged_userns=1`, the block is NOT run: the report lists it as
 * SKIP with the probe's reason, and `--fix` never rewrites it. Everywhere else (macOS, Linux where
 * the namespace holds, or a probe that cannot be read) it runs and is compared like any other block.
 * `requires=` takes only that one value.
 *
 * How a block is checked. The command runs with `sh -c <command>` from the repository root, or from
 * `cwd=` (a directory that must exist, matched case-sensitively as on the Linux CI runner), with
 * stdin closed, and is killed with every process it started after `timeout=` seconds (default 60).
 * Only stdout is compared; add `2>&1` to the command to show stderr. A non-zero exit, a kill or a
 * timeout fails the block whatever it printed.
 *
 * The command sees a fresh user, not the caller: the environment is built from scratch (an
 * allowlist, never a copy of the caller's), so no model credential, no `OMEGA_LIVE_VERTEX` and no
 * `OMEGA_*` setting of the caller can reach it by construction. It gets `PATH` (with the repo's
 * `node_modules/.bin` first), `LANG`/`LC_ALL`/`LC_CTYPE` when set, `HOME` and `TMPDIR` pointing at
 * a new empty scratch directory per block (so no `~/.omega` config leaks in and nothing one block
 * writes there reaches the next), `OMEGA_NO_UPDATE_CHECK=1`, `NO_COLOR=1`, `TERM=dumb` and
 * `NODE_NO_WARNINGS=1` (Node 22 warns about node:sqlite on stderr; Node 26 does not).
 *
 * Comparison. The fence body (dedented by the fence's own indent, for fences in list items) and the
 * command's stdout are compared line by line after one normalisation on both sides: trailing
 * whitespace is removed from every line and trailing blank lines are dropped. Nothing else is
 * forgiven: leading whitespace, inner blank lines and leading blank lines count. The report names
 * the first differing page line.
 *
 * Files scanned: the same set as scripts/check-public-docs.mjs (its `defaultDocFiles`):
 * `docs/public-docs/**\/*.md`, `docs/developer-guide/*.md`, `README.md` and
 * `examples/cookbook/**\/README.md` (a superset of `examples/cookbook/*\/README.md`). Fences are
 * found with that gate's scanner, so both gates agree on what a fence is.
 *
 * `--fix` rewrites the body of every mismatched block with the command's normalised stdout (a
 * longer fence delimiter is used when the output contains one), then checks again, so output that
 * differs between two runs still fails. It never rewrites a block whose command failed or timed
 * out. The diff is for a human to review, not to commit blind.
 *
 * KNOWN GAPS, so a pass is not read as more than it is:
 *   - Output that changes between runs (timestamps, ids, absolute temp paths) cannot be shown this
 *     way; leave such blocks unmarked.
 *   - Commands run sequentially and may write into the tree (their cwd is the checkout).
 *   - A command that reads `packages/*\/dist` needs `pnpm build` first; this gate does not build.
 *   - Fences inside blockquotes are not detected (the shared scanner's gap).
 *
 *   node scripts/check-doc-outputs.mjs                 # gate: exit 1 on any failing block
 *   node scripts/check-doc-outputs.mjs --json          # machine output
 *   node scripts/check-doc-outputs.mjs --paths docs/public-docs/quickstart.md,README.md
 *   node scripts/check-doc-outputs.mjs --fix           # rewrite mismatched blocks from real output
 *   node scripts/check-doc-outputs.mjs --shard 2/5     # one CI job's part of the pages that hold a marker
 *
 * A `--paths` entry that selects no page exits 2, so a typo cannot turn the gate into "0 files, OK".
 * Exit codes: 0 every block matches (or there are none; the report says how many ran); 1 one or
 * more violations; 2 bad arguments.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { defaultDocFiles, firstDifference, scanMarkdown, toLines } from "./check-public-docs.mjs";
import { classifyShell, signInGuardNodeOption } from "./lib/no-sign-in-guard.mjs";
import { chatShellHost, MOUNT_NAMESPACE_REQUIREMENT } from "./lib/chat-shell-host.mjs";
import { parseShard, shardOf } from "./lib/shard.mjs";

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/** Loaded by every Node process a command starts (the checker's own copy, whatever --root says). */
const SIGN_IN_GUARD = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), "lib", "no-sign-in-preload.mjs")).href;

export const OUTPUT_LANGUAGES = new Set(["text", "console"]);
export const DEFAULT_TIMEOUT_SECONDS = 60;
export const MAX_TIMEOUT_SECONDS = 3600;
/** The only variables copied from the caller. Everything else is set here or absent. */
export const PASSED_ENV = ["PATH", "LANG", "LC_ALL", "LC_CTYPE"];
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

const MARKER_CANDIDATE = /^<!--\s*output-of\b/;
const MARKER = /^<!--\s*output-of:\s*(.*?)\s*-->$/;
const TRAILING_ATTRIBUTE = /(?:^|\s+)(cwd|timeout|requires)=(\S*)$/;
const GRAMMAR = "<!-- output-of: <command> [cwd=<repo-relative dir>] [timeout=<seconds>] [requires=mount-namespace] -->";
/** The host requirements a marker may name (closed vocabulary). */
export const HOST_REQUIREMENTS = new Set([MOUNT_NAMESPACE_REQUIREMENT]);

/** A bad invocation (exit 2), as opposed to a violation (exit 1). */
class UsageError extends Error {}

function clip(text, width = 120) {
  const value = JSON.stringify(text);
  return value.length > width ? `${value.slice(0, width - 4)}…"` : value;
}

/** One marker line as `{ command, cwd, timeoutSeconds }` (plus `requires` when the marker names one), or `{ error }`. */
export function parseMarker(line) {
  const match = MARKER.exec(line.trim());
  if (!match) return { error: `malformed output-of marker ${clip(line.trim())}; expected ${GRAMMAR}` };
  let command = match[1];
  const attributes = {};
  for (let found = TRAILING_ATTRIBUTE.exec(command); found; found = TRAILING_ATTRIBUTE.exec(command)) {
    if (found[1] in attributes) return { error: `output-of marker sets ${found[1]}= twice` };
    attributes[found[1]] = found[2];
    command = command.slice(0, found.index);
  }
  command = command.trim();
  if (command === "") return { error: `output-of marker has no command; expected ${GRAMMAR}` };
  if (command.includes("-->")) return { error: "output-of command contains `-->`, which ends the HTML comment" };
  if (attributes.cwd === "") return { error: "output-of marker has an empty cwd=" };
  if (attributes.requires !== undefined && !HOST_REQUIREMENTS.has(attributes.requires)) {
    return { error: `output-of requires=${attributes.requires} is not a known host requirement; expected ${[...HOST_REQUIREMENTS].join(", ")}` };
  }
  let timeoutSeconds = DEFAULT_TIMEOUT_SECONDS;
  if (attributes.timeout !== undefined) {
    timeoutSeconds = /^\d+(?:\.\d+)?$/.test(attributes.timeout) ? Number(attributes.timeout) : NaN;
    if (!(timeoutSeconds > 0 && timeoutSeconds <= MAX_TIMEOUT_SECONDS)) {
      return { error: `output-of timeout=${attributes.timeout} is not a number of seconds in (0, ${MAX_TIMEOUT_SECONDS}]` };
    }
  }
  return { command, cwd: attributes.cwd ?? null, timeoutSeconds, ...(attributes.requires !== undefined ? { requires: attributes.requires } : {}) };
}

/** Trailing whitespace off every line, trailing blank lines dropped. Nothing else. */
export function normalizeOutput(lines) {
  const out = lines.map((line) => line.replace(/\s+$/u, ""));
  while (out.length > 0 && out[out.length - 1] === "") out.pop();
  return out;
}

function dedent(line, indent) {
  let cut = 0;
  while (cut < indent.length && cut < line.length && (line[cut] === " " || line[cut] === "\t")) cut += 1;
  return line.slice(cut);
}

/** A repo-relative directory that exists with exactly this spelling, or the reason it does not. */
function resolveCwd(root, raw) {
  if (raw === null) return { dir: root, label: "." };
  if (raw.startsWith("/")) return { error: `cwd=${raw} is absolute; it must be repo-relative` };
  const relative = path.posix.normalize(raw.replace(/^\.\//, ""));
  if (relative === ".." || relative.startsWith("../")) return { error: `cwd=${raw} leaves the repository` };
  let current = root;
  for (const part of relative.split("/").filter((segment) => segment !== "" && segment !== ".")) {
    let names;
    try {
      names = readdirSync(current);
    } catch {
      names = [];
    }
    if (!names.includes(part)) return { error: `cwd=${raw} does not exist (paths are case-sensitive, as on CI)` };
    current = path.join(current, part);
  }
  if (!statSync(current).isDirectory()) return { error: `cwd=${raw} is not a directory` };
  return { dir: current, label: relative };
}

/**
 * The whole environment a command sees: an allowlist plus fresh HOME and TMPDIR.
 *
 * Sign-in guard: `NODE_OPTIONS` loads scripts/lib/no-sign-in-preload.mjs in every Node process the
 * command starts, so a CLI that would open a browser, read the macOS Keychain, or start the real
 * `codex` or `claude` CLI exits non-zero and says what it tried. `runCommand` also checks the shell
 * string first and does not run a command that would do one of those itself.
 */
export function commandEnv(root, scratch, parent = process.env) {
  const env = {};
  for (const name of PASSED_ENV) if (parent[name] !== undefined) env[name] = parent[name];
  env.PATH = [path.join(root, "node_modules", ".bin"), parent.PATH || "/usr/bin:/bin"].join(path.delimiter);
  return {
    ...env,
    HOME: scratch.home,
    TMPDIR: scratch.tmp,
    OMEGA_NO_UPDATE_CHECK: "1",
    NO_COLOR: "1",
    TERM: "dumb",
    NODE_NO_WARNINGS: "1",
    NODE_OPTIONS: signInGuardNodeOption(SIGN_IN_GUARD)
  };
}

function killGroup(pid) {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

/** Run one command in its own process group and scratch HOME; never rejects. */
export function runCommand(root, block) {
  const scratchRoot = mkdtempSync(path.join(tmpdir(), "omega-doc-outputs-"));
  const scratch = { home: path.join(scratchRoot, "home"), tmp: path.join(scratchRoot, "tmp") };
  mkdirSync(scratch.home);
  mkdirSync(scratch.tmp);
  const started = Date.now();
  const env = commandEnv(root, scratch);
  const signIn = classifyShell(block.command, { cwd: block.dir, pathValue: env.PATH });
  if (signIn !== undefined) {
    rmSync(scratchRoot, { recursive: true, force: true });
    const spawnError = `blocked by the sign-in guard: this ${signIn} (scripts/lib/no-sign-in-guard.mjs)`;
    return Promise.resolve({ code: null, signal: null, timedOut: false, overflow: false, spawnError, stdout: "", stderr: "", ms: 0 });
  }
  return new Promise((resolve) => {
    const child = spawn("sh", ["-c", block.command], { cwd: block.dir, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
    const stdout = [];
    const stderr = [];
    let bytes = 0;
    let timedOut = false;
    let overflow = false;
    let settled = false;
    child.stdout.on("data", (chunk) => {
      bytes += chunk.length;
      if (bytes > MAX_OUTPUT_BYTES) {
        overflow = true;
        killGroup(child.pid);
      } else stdout.push(chunk);
    });
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child.pid);
      // A process that left the group (setsid) can still hold the pipes open; stop waiting on them.
      setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
      }, 1000).unref();
    }, block.timeoutSeconds * 1000);
    const finish = (code, signal, spawnError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child.pid) killGroup(child.pid); // nothing it started outlives the block
      try {
        rmSync(scratchRoot, { recursive: true, force: true, maxRetries: 3 });
      } catch {
        // A killed process may still be writing there; the OS temp cleaner gets the rest.
      }
      resolve({
        code,
        signal,
        timedOut,
        overflow,
        spawnError: spawnError ? String(spawnError.message ?? spawnError) : null,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
        ms: Date.now() - started
      });
    };
    child.on("error", (error) => finish(null, null, error));
    child.on("close", (code, signal) => finish(code, signal, null));
  });
}

function tail(text, count = 5) {
  return toLines(text)
    .filter((line) => line.trim() !== "")
    .slice(-count)
    .map((line) => (line.length > 300 ? `${line.slice(0, 297)}...` : line));
}

/** The marked blocks of one page, plus violations for markers that cannot be run. */
export function collectBlocks(root, file, text, report) {
  const scan = scanMarkdown(text);
  const fenceAt = new Map(scan.fences.map((fence) => [fence.open, fence]));
  const blocks = [];
  for (let index = 0; index < scan.lines.length; index += 1) {
    if (scan.inFence[index] || scan.inComment[index] || !MARKER_CANDIDATE.test(scan.lines[index].trim())) continue;
    const marker = parseMarker(scan.lines[index]);
    if (marker.error) {
      report(index + 1, "marker-malformed", marker.error);
      continue;
    }
    let next = index + 1;
    while (next < scan.lines.length && scan.lines[next].trim() === "") next += 1;
    const fence = fenceAt.get(next);
    if (!fence) {
      report(index + 1, "marker-dangling", `output-of marker for \`${marker.command}\` is not followed by a text or console fence`);
      continue;
    }
    if (!OUTPUT_LANGUAGES.has(fence.lang)) {
      report(index + 1, "fence-language", `output-of marker sits on a \`${fence.lang || "(no language)"}\` fence; output blocks must be \`text\` or \`console\``);
      continue;
    }
    if (fence.close === null) {
      report(fence.open + 1, "fence-unclosed", "the output fence is never closed; it swallows the rest of the page");
      continue;
    }
    const where = resolveCwd(root, marker.cwd);
    if (where.error) {
      report(index + 1, "cwd-missing", where.error);
      continue;
    }
    const body = scan.lines.slice(fence.open + 1, fence.close).map((line) => dedent(line, fence.indent));
    blocks.push({ file, line: index + 1, ...marker, cwd: where.label, dir: where.dir, fence, body });
  }
  return blocks;
}

/** Compare one block's run with its fence; report and return the status. */
function judge(block, run, report) {
  const at = (line, code, message, detail) => report(line, code, message, { command: block.command, cwd: block.cwd, ...detail });
  if (run.timedOut) {
    at(block.line, "command-timeout", `\`${block.command}\` did not finish within ${block.timeoutSeconds} s; it and every process it started were killed`, {
      stderrTail: tail(run.stderr)
    });
    return "timeout";
  }
  if (run.spawnError || run.overflow || run.code !== 0) {
    const why = run.spawnError
      ? `could not start: ${run.spawnError}`
      : run.overflow
        ? `printed more than ${MAX_OUTPUT_BYTES} bytes`
        : run.code === null
          ? `was killed by ${run.signal}`
          : `exited ${run.code}`;
    const stderrTail = tail(run.stderr);
    at(block.line, "command-failed", `\`${block.command}\` ${why} (cwd ${block.cwd})${stderrTail.length ? `; stderr: ${stderrTail.join(" | ")}` : ""}`, {
      exitCode: run.code,
      signal: run.signal,
      stderrTail,
      stdoutTail: tail(run.stdout)
    });
    return "failed";
  }
  const shown = normalizeOutput(block.body);
  const printed = normalizeOutput(toLines(run.stdout));
  const difference = firstDifference(shown, printed);
  if (!difference) return "pass";
  const counts = `\`${block.command}\` printed ${printed.length} line(s) but the fence shows ${shown.length}`;
  let pageLine = block.fence.open + 2 + difference.index;
  let message;
  if (difference.found === undefined) {
    pageLine = block.fence.close + 1;
    message = `${counts}; the fence is missing output line ${difference.index + 1}: ${clip(difference.expected)}`;
  } else if (difference.expected === undefined) {
    message = `${counts}; page line ${pageLine} shows ${clip(difference.found)}, which the command did not print`;
  } else {
    message = `page line ${pageLine} shows ${clip(difference.found)} but \`${block.command}\` printed ${clip(difference.expected)} (output line ${difference.index + 1})`;
  }
  at(pageLine, "output-mismatch", message, {
    markerLine: block.line,
    pageLine,
    outputLine: difference.index + 1,
    shown: difference.found ?? null,
    printed: difference.expected ?? null
  });
  return "mismatch";
}

/** Rewrite the mismatched fences of one page with what their commands printed. */
export function rewritePage(root, file, snapshot, rewrites) {
  const absolute = path.join(root, file);
  const original = readFileSync(absolute, "utf8");
  if (original !== snapshot) return 0; // edited during the run: leave it to the next run
  const lines = [...toLines(original)];
  for (const { fence, printed } of [...rewrites].sort((left, right) => right.fence.open - left.fence.open)) {
    let length = fence.length;
    for (const line of printed) {
      const run = new RegExp(`^\\s*(${fence.char === "`" ? "`" : "~"}{3,})`).exec(line);
      if (run && run[1].length >= length) length = run[1].length + 1;
    }
    const delimiter = fence.char.repeat(length);
    const body = printed.map((line) => (line === "" ? "" : fence.indent + line));
    lines.splice(fence.open, fence.close - fence.open + 1, `${fence.indent}${delimiter}${fence.info}`, ...body, `${fence.indent}${delimiter}`);
  }
  const newline = original.includes("\r\n") ? "\r\n" : "\n";
  writeFileSync(absolute, lines.join(newline) + (/\n$/.test(original) ? newline : ""));
  return rewrites.length;
}

/** The files to check; a `--paths` entry that selects no page is a usage error. */
function selectFiles(root, paths) {
  const all = defaultDocFiles(root);
  if (!paths || paths.length === 0) return all;
  const selected = new Set();
  const unmatched = [];
  for (const raw of paths) {
    let absolute = path.resolve(process.cwd(), raw);
    if (path.relative(root, absolute).startsWith("..")) absolute = path.resolve(root, raw);
    const relative = path.relative(root, absolute).split(path.sep).join("/");
    if (relative.startsWith("..")) {
      unmatched.push(raw);
      continue;
    }
    const inScope = all.filter((file) => relative === "" || file === relative || file.startsWith(`${relative}/`));
    for (const file of inScope) selected.add(file);
    if (inScope.length === 0 && relative.endsWith(".md") && existsSync(absolute) && statSync(absolute).isFile()) selected.add(relative);
    else if (inScope.length === 0) unmatched.push(raw);
  }
  if (unmatched.length > 0) {
    throw new UsageError(`--paths ${unmatched.map((entry) => JSON.stringify(entry)).join(", ")} matched no page this gate checks`);
  }
  return [...selected].sort();
}

/** The pages of one part: only pages that mention `output-of` have anything to check, so only they are shared out. */
export function shardPages(root, files, shard) {
  if (shard === undefined) return files;
  const pages = shardOf(files.filter((file) => readFileSync(path.join(root, file), "utf8").includes("output-of")), shard);
  if (pages.length === 0) throw new UsageError(`--shard ${shard.index}/${shard.count} selects no page`);
  return pages;
}

/**
 * Why this host cannot show a block's output (its `requires=` is unmet here), or null when the block runs.
 * Asked only for a block that names a requirement, so a page without one never loads the probe.
 */
async function unmetRequirement(block, host) {
  if (block.requires !== MOUNT_NAMESPACE_REQUIREMENT) return null;
  const answer = await host();
  if (!answer.unconfined) return null;
  return `this host gives chat's shell no Linux mount namespace (${answer.reason}), so every command asks first; the page shows the output where the namespace holds`;
}

async function checkFiles(root, files, host) {
  const violations = [];
  const blocks = [];
  const rewrites = new Map();
  for (const file of files) {
    const text = readFileSync(path.join(root, file), "utf8");
    const report = (line, code, message, detail) => violations.push({ file, line, check: "output", code, message, ...(detail ? { detail } : {}) });
    for (const block of collectBlocks(root, file, text, report)) {
      const skip = await unmetRequirement(block, host);
      if (skip !== null) {
        blocks.push({ file, line: block.line, command: block.command, cwd: block.cwd, timeoutSeconds: block.timeoutSeconds, requires: block.requires, status: "skipped", skipReason: skip, exitCode: null, ms: 0 });
        continue;
      }
      const run = await runCommand(root, block);
      const status = judge(block, run, report);
      blocks.push({ file, line: block.line, command: block.command, cwd: block.cwd, timeoutSeconds: block.timeoutSeconds, ...(block.requires !== undefined ? { requires: block.requires } : {}), status, exitCode: run.code, ms: run.ms });
      if (status === "mismatch") {
        if (!rewrites.has(file)) rewrites.set(file, { snapshot: text, fences: [] });
        rewrites.get(file).fences.push({ fence: block.fence, printed: normalizeOutput(toLines(run.stdout)) });
      }
    }
  }
  violations.sort((left, right) => left.file.localeCompare(right.file) || left.line - right.line || left.code.localeCompare(right.code));
  const byFile = {};
  const byCode = {};
  for (const violation of violations) {
    byFile[violation.file] = (byFile[violation.file] ?? 0) + 1;
    byCode[violation.code] = (byCode[violation.code] ?? 0) + 1;
  }
  const skippedCount = blocks.filter((block) => block.status === "skipped").length;
  const result = { ok: violations.length === 0, root, checkedFiles: files, blockCount: blocks.length - skippedCount, skippedCount, blocks, violationCount: violations.length, summary: { byFile, byCode }, violations };
  return { result, rewrites };
}

/**
 * Run the gate and return the report object (also what `--json` prints). `options.host` answers
 * whether chat's shell lacks its mount namespace here (`{ unconfined, reason }`); it defaults to the
 * product's probe through scripts/lib/chat-shell-host.mjs, and tests pass their own.
 */
export async function runChecks(options = {}) {
  const root = path.resolve(options.root ?? DEFAULT_ROOT);
  const files = shardPages(root, selectFiles(root, options.paths), options.shard);
  const host = options.host ?? (() => chatShellHost({ root }));
  const first = await checkFiles(root, files, host);
  if (!options.fix) return first.result;
  const fixed = [];
  for (const [file, { snapshot, fences }] of first.rewrites) {
    const count = rewritePage(root, file, snapshot, fences);
    if (count > 0) fixed.push({ file, fences: count });
  }
  if (fixed.length === 0) return { ...first.result, fixed };
  return { ...(await checkFiles(root, files, host)).result, fixed };
}

export function formatReport(result) {
  const skipped = result.skippedCount ?? 0;
  const out = [`check-doc-outputs: ${result.checkedFiles.length} files, ${result.blockCount} output-of block(s) run${skipped > 0 ? `, ${skipped} skipped on this host` : ""}`];
  if (result.fixed) {
    const total = result.fixed.reduce((sum, entry) => sum + entry.fences, 0);
    out.push(`--fix: rewrote ${total} fence(s) in ${result.fixed.length} file(s)${result.fixed.map((entry) => `\n  ${entry.file} (${entry.fences})`).join("")}; review the diff, then checked again`);
  }
  for (const block of result.blocks) {
    if (block.status === "skipped") {
      out.push(`  SKIP  ${`${block.file}:${block.line}`.padEnd(48)} ${clip(block.command, 70)}  (requires=${block.requires}: ${block.skipReason})`);
      continue;
    }
    out.push(`  ${block.status === "pass" ? "PASS" : "FAIL"}  ${`${block.file}:${block.line}`.padEnd(48)} ${clip(block.command, 70)}  (${(block.ms / 1000).toFixed(1)} s)`);
  }
  let current = null;
  for (const violation of result.violations) {
    if (violation.file !== current) {
      current = violation.file;
      out.push("", `${current}  (${result.summary.byFile[current]})`);
    }
    out.push(`  L${String(violation.line).padEnd(5)} ${violation.code.padEnd(18)} ${violation.message}`);
  }
  const skipNote = skipped > 0
    ? ` ${skipped} block(s) marked requires=mount-namespace were NOT run on this host (see the SKIP lines); they are checked where chat's shell gets its Linux mount namespace.`
    : "";
  if (result.violations.length > 0) {
    out.push("", `FAIL: ${result.violationCount} violation(s) in ${Object.keys(result.summary.byFile).length} file(s).${skipNote}`);
  } else if (result.blockCount === 0 && skipped === 0) {
    out.push("", "OK: no output-of blocks in these files; nothing was run.");
  } else if (result.blockCount === 0) {
    out.push("", `OK: no output-of block ran here.${skipNote}`);
  } else {
    out.push("", `OK: all ${result.blockCount} output-of block(s)${skipped > 0 ? " that ran" : ""} match.${skipNote}`);
  }
  return out.join("\n");
}

const USAGE = `usage: node scripts/check-doc-outputs.mjs [--json] [--fix] [--paths <p>[,<p>...]] [--shard <i>/<n>] [--root <dir>]
marker: ${GRAMMAR}`;

export function parseArgs(argv) {
  const options = { paths: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--json") options.json = true;
    else if (argument === "--fix") options.fix = true;
    else if (argument === "--help" || argument === "-h") options.help = true;
    else if (argument === "--paths" || argument === "--root" || argument === "--shard") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) throw new Error(`${argument} needs a value`);
      if (argument === "--paths") options.paths.push(...value.split(",").filter(Boolean));
      else if (argument === "--shard") options.shard = parseShard(value);
      else options.root = value;
      index += 1;
    } else throw new Error(`unknown argument: ${argument}`);
  }
  return options;
}

async function main(argv) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`${error.message}\n${USAGE}\n`);
    return 2;
  }
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  let result;
  try {
    result = await runChecks(options);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    process.stderr.write(`${error.message}\n${USAGE}\n`);
    return 2;
  }
  process.stdout.write(options.json ? `${JSON.stringify(result, null, 2)}\n` : `${formatReport(result)}\n`);
  return result.ok ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
