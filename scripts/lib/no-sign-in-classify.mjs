/**
 * What counts as reaching a sign-in, for the test sign-in guard (no-sign-in-guard.mjs).
 *
 * `classifyCommand(command, args)` says why starting that process would reach a sign-in, or returns
 * `undefined` when it is fine. It flags a process that would:
 *   - open a browser: `open`, `xdg-open` (and the other Linux openers), `cmd /c start`,
 *     `python -m webbrowser`, or `osascript -e 'open location "..."'`;
 *   - read the macOS Keychain: `security find-generic-password` / `find-internet-password`
 *     (macOS shows a permission prompt);
 *   - start a real `codex` or `claude`: the name resolves (through PATH, or as a path) to a file that
 *     is not a test stand-in. A stand-in is any file under the OS temp directory or the repo checkout,
 *     except one inside node_modules (an installed codex/claude package is the real CLI). A symlink
 *     is judged by the file it points to, never by where the link sits. Through a
 *     package runner (`npx`, `pnpm exec`, `pnpm dlx`, `npm exec`/`exe`, `yarn dlx`, `bunx`) `codex`, `claude`,
 *     `@openai/codex` and `@anthropic-ai/claude-code` always count as the real CLI.
 * Launcher prefixes are looked through: `env [VAR=x] cmd`, `/usr/bin/env cmd`, `sudo`, `doas`, `time`,
 * `nice`, `nohup`, `exec`, `command`, `timeout`, `stdbuf`. `command -v codex` is a lookup, not a run.
 *
 * A shell string (`sh -c "..."`, `exec(...)`) is checked word by word at the start of each command.
 * There `open` and the other openers count only when given a URL, because a shell string can carry
 * other languages (`python -c "print(open(f).read())"`, a heredoc).
 *
 * Known limits, kept in the guard's header too: the shell parsing is a heuristic (first word of each
 * `;`, `&&`, `||`, `|`, `&` segment); a command name computed at run time (`"$(command -v codex)" login`)
 * is not seen; a `which codex` probe is not a run and is not flagged.
 */

import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const BROWSER_OPENERS = new Set(["open", "xdg-open", "sensible-browser", "x-www-browser", "gnome-open", "kde-open", "wslview"]);
const SIGN_IN_CLIS = new Set(["codex", "claude"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash"]);
const URL_ARG = /^["']?(https?|file):\/\//i;
// The package a runner downloads or runs, mapped to the CLI it starts.
const SIGN_IN_PACKAGES = new Map([
  ["codex", "codex"],
  ["@openai/codex", "codex"],
  ["claude", "claude"],
  ["@anthropic-ai/claude-code", "claude"]
]);
// Launchers that run the command after their own options, with the options that take a separate value.
const LAUNCHERS = new Map([
  ["env", new Set(["-u", "--unset", "-C", "--chdir", "-P", "-S", "--split-string"])],
  ["sudo", new Set(["-u", "-g", "-C", "-D", "-h", "-p", "-r", "-t", "-T", "-U"])],
  ["doas", new Set(["-u", "-C"])],
  ["time", new Set(["-f", "-o"])],
  ["nice", new Set(["-n"])],
  ["nohup", new Set()],
  ["exec", new Set(["-a"])],
  ["command", new Set()],
  ["timeout", new Set(["-s", "--signal", "-k", "--kill-after"])],
  ["stdbuf", new Set(["-i", "-o", "-e"])]
]);
const PACKAGE_RUNNERS = new Set(["npx", "pnpx", "bunx"]);
const PACKAGE_MANAGER_RUNS = new Map([
  ["pnpm", new Set(["exec", "dlx"])],
  ["npm", new Set(["exec", "exe", "x"])], // npm runs the unique prefix `exe` as `exec`
  ["yarn", new Set(["exec", "dlx"])],
  ["bun", new Set(["x"])]
]);
const RUNNER_VALUE_FLAGS = new Set(["-p", "--package", "-c", "--call", "--workspace", "-w", "--prefix", "-C", "--dir"]);
const SHELL_WORDS = new Set(["then", "do", "else", "elif", "if", "while", "until", "!", "{"]);

function realOrSelf(target) {
  try {
    return realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

/** Directories whose files count as test stand-ins: the OS temp directories and the repo checkout. */
export function defaultStandInRoots() {
  const roots = new Set([tmpdir(), realOrSelf(tmpdir()), "/tmp", "/private/tmp", REPO_ROOT, realOrSelf(REPO_ROOT)]);
  return [...roots];
}

function isUnder(file, roots) {
  // An installed package's binary (node_modules/.bin/codex, @openai/codex, @anthropic-ai/claude-code) is
  // the real CLI even though it lives inside the checkout, so it never counts as a stand-in.
  if (file.split(/[\\/]/).includes("node_modules")) return false;
  return roots.some((root) => file === root || file.startsWith(root.endsWith(path.sep) ? root : root + path.sep));
}

function isExecutableFile(file) {
  try {
    if (!statSync(file).isFile()) return false;
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Where `command` would run from: itself when it has a slash, else the first match on PATH. */
export function resolveCommand(command, { cwd = process.cwd(), pathValue = process.env.PATH ?? "" } = {}) {
  if (command.includes("/")) {
    const file = path.resolve(cwd, command);
    return isExecutableFile(file) ? file : undefined;
  }
  for (const dir of pathValue.split(path.delimiter)) {
    if (dir === "") continue;
    const file = path.join(path.resolve(cwd, dir), command);
    if (isExecutableFile(file)) return file;
  }
  return undefined;
}

function baseName(command) {
  return path.basename(command).replace(/\.(exe|cmd|bat)$/i, "").toLowerCase();
}

function unquote(word) {
  return word.replace(/^["']|["']$/g, "");
}

/** The words that start each command in a shell string (`a && b | c; d`). Good enough for tests. */
export function shellCommandWords(script) {
  const words = [];
  for (const segment of String(script).split(/&&|\|\||[;|&\n()]/)) {
    const tokens = segment.trim().split(/\s+/).filter(Boolean);
    let index = 0;
    while (index < tokens.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[index]) || SHELL_WORDS.has(tokens[index]))) index += 1;
    if (index < tokens.length) words.push({ command: unquote(tokens[index]), args: tokens.slice(index + 1).map(unquote) });
  }
  return words;
}

/** The index of the first argument after a launcher's own options (and `VAR=value` words for env/sudo). */
function afterOptions(list, valueFlags, { assignments = false } = {}) {
  let index = 0;
  while (index < list.length) {
    const arg = list[index];
    if (arg === "--") return index + 1;
    if (assignments && /^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) index += 1;
    else if (arg === "-") index += 1;
    else if (arg.startsWith("-")) index += valueFlags.has(arg) ? 2 : 1;
    else return index;
  }
  return index;
}

/** The package name in a runner spec: `@openai/codex@latest` → `@openai/codex`, `codex@1` → `codex`. */
function packageName(spec) {
  const bare = spec.replace(/^npm:/, "");
  const at = bare.indexOf("@", bare.startsWith("@") ? 1 : 0);
  return at === -1 ? bare : bare.slice(0, at);
}

/** `npx [options] <package or bin> [args]` and friends: which sign-in CLI it starts, if any. */
function classifyPackageRun(label, list, options) {
  const packages = [];
  let index = 0;
  while (index < list.length) {
    const arg = list[index];
    if (arg === "--") {
      index += 1;
      break;
    }
    if (!arg.startsWith("-")) break;
    const [flag, inline] = arg.split(/=(.*)/s, 2);
    const value = inline ?? (RUNNER_VALUE_FLAGS.has(flag) ? list[index + 1] : undefined);
    if ((flag === "-p" || flag === "--package") && value !== undefined) packages.push(value);
    if ((flag === "-c" || flag === "--call") && value !== undefined) {
      const why = classifyShell(value, options);
      if (why !== undefined) return why;
    }
    index += inline === undefined && RUNNER_VALUE_FLAGS.has(flag) ? 2 : 1;
  }
  const target = list[index];
  for (const spec of [...packages, ...(target !== undefined ? [target] : [])]) {
    const cli = SIGN_IN_PACKAGES.get(packageName(spec));
    if (cli !== undefined) return `starts the real ${cli} CLI (${label} ${list.join(" ")}), which can open its sign-in`;
  }
  return undefined;
}

function classify(command, list, options, inShell, depth) {
  if (typeof command !== "string" || command === "" || depth > 8) return undefined;
  const name = baseName(command);
  const { cwd, pathValue, standInRoots } = options;
  if (BROWSER_OPENERS.has(name)) {
    if (inShell && !list.some((arg) => URL_ARG.test(arg))) return undefined;
    return `opens a browser (${name} ${list.join(" ")})`.trim();
  }
  if (name === "cmd" && list.some((arg) => arg.toLowerCase() === "start")) return `opens a browser (cmd ${list.join(" ")})`;
  if (/^python[0-9.]*$/.test(name) && list.some((arg, i) => arg === "-m" && list[i + 1] === "webbrowser")) {
    return `opens a browser (${name} ${list.join(" ")})`;
  }
  if (name === "osascript" && list.some((arg) => /\bopen location\b/i.test(arg))) return `opens a browser (osascript ${list.join(" ")})`;
  if (name === "security" && /^find-(generic|internet)-password$/.test(list[0] ?? "")) {
    return `reads the macOS Keychain (security ${list[0]}), which shows a permission prompt`;
  }
  if (SIGN_IN_CLIS.has(name)) {
    const resolved = resolveCommand(command, { ...(cwd !== undefined ? { cwd } : {}), ...(pathValue !== undefined ? { pathValue } : {}) });
    if (resolved === undefined) return undefined; // not installed: the spawn fails with ENOENT on its own
    // Judged by the file the name resolves to: a link in a temp folder to an installed codex is the
    // real CLI, and realOrSelf falls back to the path itself when it is not a link.
    if (isUnder(realOrSelf(resolved), standInRoots)) return undefined;
    return `starts the real ${name} CLI (${resolved}), which can open its sign-in`;
  }
  if (SHELLS.has(name)) {
    const scriptIndex = list.findIndex((arg) => /^-[a-z]*c[a-z]*$/.test(arg));
    if (scriptIndex !== -1 && list[scriptIndex + 1] !== undefined) return classifyShell(list[scriptIndex + 1], options);
    return undefined;
  }
  if (LAUNCHERS.has(name)) {
    if (name === "command" && list.some((arg) => arg === "-v" || arg === "-V")) return undefined; // a lookup, not a run
    let index = afterOptions(list, LAUNCHERS.get(name), { assignments: name === "env" || name === "sudo" });
    if (name === "timeout") index += 1; // the duration
    if (index >= list.length) return undefined;
    return classify(list[index], list.slice(index + 1), options, inShell, depth + 1);
  }
  if (PACKAGE_RUNNERS.has(name)) return classifyPackageRun(name, list, options);
  const runs = PACKAGE_MANAGER_RUNS.get(name);
  if (runs !== undefined && runs.has(list[0] ?? "")) return classifyPackageRun(`${name} ${list[0]}`, list.slice(1), options);
  return undefined;
}

function withDefaults({ cwd, pathValue, standInRoots = defaultStandInRoots() } = {}) {
  return { cwd, pathValue, standInRoots };
}

/**
 * Why starting `command args` would reach a sign-in, or `undefined` when it is fine.
 * Pure apart from the file-system lookup, so tests can call it directly.
 */
export function classifyCommand(command, args = [], options = {}) {
  const list = Array.isArray(args) ? args.map(String) : [];
  return classify(command, list, withDefaults(options), false, 0);
}

/** `classifyCommand` for each command a shell string starts. */
export function classifyShell(script, options = {}) {
  const resolved = withDefaults(options);
  for (const word of shellCommandWords(script)) {
    const why = classify(word.command, word.args, resolved, true, 0);
    if (why !== undefined) return why;
  }
  return undefined;
}
