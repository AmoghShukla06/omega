import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync } from "node:fs";
import path from "node:path";
import { matchGlob } from "@omega/core";
import { chatForbiddenPaths } from "./chat/sandbox-policy.js";

export interface InstructionFileOptions {
  workspaceRoot: string;
  cwd: string;
  /**
   * Resolved Omega home (including `.omega` when using the default). Leave it out to load no user layer at all: no
   * user-home file is opened or listed (the trust card's preview of a directory's own files).
   */
  homeDir?: string;
  trusted: boolean;
  maxFileChars?: number;
  maxTotalChars?: number;
}

export interface InstructionFileSource {
  layer: string;
  path: string;
  chars: number;
  included: boolean;
  content?: string;
  truncated?: boolean;
  omittedReason?: "not trusted" | "outside the workspace" | "imports deeper than 4 levels" | "already imported" | "over the size cap" |
    "secret or internal file" | "not an instruction file" | "hard-linked file";
}

type Location = Pick<InstructionFileSource, "layer" | "path">;
type Skip = NonNullable<InstructionFileSource["omittedReason"]>;
const COMPAT = ["CLAUDE.md", "GEMINI.md", ".cursorrules", ".cursor/rules.md", ".github/copilot-instructions.md", ".omega/instructions.md", ".omega/team-policy.md"];
const PERSONAL_IDENTITY_FILES = ["SOUL.md", "IDENTITY.md", "USER.md", "BOOTSTRAP.md"];
// Bound discovery and expansion even for empty imports, sparse files, and enormous directories.
const MAX_ENTRIES = 4096;
const MAX_READ_BYTES = 4 * 1024 * 1024;
const MAX_SCAN_BYTES = 16 * 1024 * 1024;
const linked = (file: string): boolean => { try { return lstatSync(file).nlink > 1; } catch { return false; } };

function real(file: string): string | undefined {
  try { return realpathSync(file); } catch { return undefined; }
}
function inside(root: string, file: string): boolean {
  const rel = path.relative(root, file);
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}
function present(file: string): boolean {
  try { const s = lstatSync(file); return s.isFile() || s.isSymbolicLink(); } catch { return false; }
}
// Names and paths reach terminals: escape control characters, and bidi, zero-width and line separators that spoof a name.
function printable(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f]/g, c => `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`).replace(/[\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}
function limit(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

// Open the canonical pathname without following the leaf. Verify the opened object before reading,
// not just the pathname before open: an intermediate directory may have changed in between.
function procFdPath(fd: number): string | undefined {
  return process.platform === "linux" && existsSync("/proc/self/fd") ? `/proc/self/fd/${fd}` : undefined;
}
function checkedOpen(file: string, directory = false, single = false): number | undefined {
  let fd: number | undefined;
  try {
    if (real(file) !== file) return undefined;
    const initial = lstatSync(file, { bigint: true });
    if (!(directory ? initial.isDirectory() : initial.isFile()) || (single && initial.nlink > 1n)) return undefined;
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0) | (directory ? constants.O_DIRECTORY ?? 0 : 0));
    const opened = fstatSync(fd, { bigint: true });
    const named = lstatSync(file, { bigint: true });
    const descriptorPath = procFdPath(fd);
    if ((directory ? opened.isDirectory() : opened.isFile()) && (!single || opened.nlink === 1n) && opened.dev === initial.dev && opened.ino === initial.ino &&
        opened.dev === named.dev && opened.ino === named.ino && real(file) === file &&
        (!descriptorPath || real(descriptorPath) === file)) return fd;
  } catch { /* optional or concurrently removed */ }
  if (fd !== undefined) closeSync(fd);
  return undefined;
}

// `seen` holds fully included files; `active` is the current import chain (the cycle guard).
interface Budget { bytes: number; remaining: number; visits: number; seen: Set<string>; active: Set<string>; }
// `partial`: a nested import was skipped for budget or depth, so the expansion is incomplete.
interface Raw { text: string; truncated: boolean; partial?: boolean; }
function readPrefix(file: string, bytes: number, budget: Budget, single: boolean): Raw | undefined {
  const fd = checkedOpen(file, false, single);
  if (fd === undefined) return undefined;
  try {
    const size = fstatSync(fd).size;
    const buffer = Buffer.allocUnsafe(Math.min(size, bytes, budget.bytes));
    let length = 0;
    while (length < buffer.length) {
      const n = readSync(fd, buffer, length, buffer.length - length, length);
      if (!n) break;
      length += n;
    }
    budget.bytes -= length;
    return { text: buffer.toString("utf8", 0, length).replace(/\r\n/g, "\n"), truncated: size > length };
  } catch { return undefined; } finally { closeSync(fd); }
}

function ruleNames(dir: string, cursor: boolean): string[] {
  const fd = checkedOpen(dir, true);
  if (fd === undefined) return [];
  try {
    const listing = opendirSync(procFdPath(fd) ?? dir);
    const names: string[] = [];
    try {
      for (let i = 0; i < MAX_ENTRIES; i++) {
        const entry = listing.readSync();
        if (!entry) break;
        if ((cursor ? /\.mdc?$/i : /\.md$/i).test(entry.name)) names.push(entry.name);
      }
    } finally { listing.closeSync(); }
    return names.sort();
  } catch { return []; } finally { closeSync(fd); }
}

function ruleBody(raw: Raw): { body: Raw; paths?: string[] } {
  const text = raw.text.startsWith("\ufeff") ? raw.text.slice(1) : raw.text;
  if (!text.startsWith("---\n")) return { body: raw };
  const end = /^---[ \t]*$/gm;
  end.lastIndex = 4;
  const close = end.exec(text);
  if (!close && raw.truncated) return { body: raw, paths: [] };
  const header = text.slice(4, close?.index);
  const scoped = /^[ \t]*(?:paths|globs|alwaysApply)\s*:/m.test(header);
  // Frontmatter holds only keys, list items, indented lines and comments; a plain Markdown section
  // between two thematic breaks is rule text.
  const metadata = /^[A-Za-z_][\w.-]*\s*:/m.test(header) &&
    header.split("\n").every(line => !line.trim() || /^(?:[A-Za-z_][\w.-]*\s*:|[ \t]|#)/.test(line));
  if (!close || !metadata) return { body: raw, ...(scoped ? { paths: [] } : {}) };
  const body = { ...raw, text: text.slice(close.index + close[0].length + 1) };
  // A scope key nested under another key is not understood: such a rule is not applied.
  if (/^[ \t]+(?:paths|globs|alwaysApply)\s*:/m.test(header)) return { body, paths: [] };
  const field = /^paths\s*:(.*)$/m.exec(header);
  if (!field) {
    // Cursor frontmatter: alwaysApply: true applies everywhere, globs scope the rule, and a rule with
    // alwaysApply: false and no globs is attached on request in Cursor, which chat cannot do.
    const applyAll = scalar(/^alwaysApply\s*:(.*)$/m.exec(header)?.[1] ?? "");
    if (applyAll === "true") return { body };
    const globs = cursorGlobs(header);
    if (globs?.length) return { paths: globs, body };
    return applyAll === "false" || globs ? { body, paths: [] } : { body };
  }
  try {
    const globs: unknown = JSON.parse(field[1]!.trim());
    if (Array.isArray(globs) && globs.every(g => typeof g === "string")) return { paths: globs, body };
  } catch { /* invalid scope is never an always-on rule */ }
  return { body: raw, paths: [] };
}

// A YAML scalar without its trailing comment and surrounding quotes.
function scalar(value: string): string {
  return value.replace(/\s+#.*$/, "").trim().replace(/^(["'])(.*)\1$/, "$2");
}

// `globs:` holds a comma-separated list (commas inside {} belong to the glob), a JSON-style array,
// or a YAML block list.
function cursorGlobs(header: string): string[] | undefined {
  const field = /^globs\s*:(.*)$/m.exec(header);
  if (!field) return undefined;
  const value = scalar(field[1]!);
  let globs: string[] = [];
  if (value.startsWith("[")) {
    let parsed: unknown;
    try { parsed = JSON.parse(value); } catch { return []; }
    if (!Array.isArray(parsed) || !parsed.every(g => typeof g === "string")) return [];
    globs = parsed;
  } else if (value) {
    let depth = 0, start = 0;
    for (let i = 0; i < value.length; i++) {
      if (value[i] === "{") depth++;
      else if (value[i] === "}") depth = Math.max(0, depth - 1);
      else if (value[i] === "," && !depth) { globs.push(value.slice(start, i)); start = i + 1; }
    }
    globs.push(value.slice(start));
  } else {
    for (const line of header.slice(field.index + field[0].length + 1).split("\n")) {
      if (!line.trim() || line.trim().startsWith("#")) continue;
      const item = /^\s*-\s*(.*)$/.exec(line);
      if (!item) break;
      globs.push(item[1]!);
    }
  }
  return globs.map(scalar).filter(Boolean);
}

// The shared matcher compiles globs to RegExp. Bound brace expansion and keep repeated
// wildcard runs separated by literal slashes so they cannot compete for the same text.
function matchStarPattern(pattern: string, file: string): boolean {
  // DP over reachable path offsets: each token scans the path once, without regex backtracking.
  let prior = new Uint8Array(file.length + 1);
  prior[0] = 1;
  for (let i = 0; i < pattern.length; i++) {
    const token = pattern[i];
    const next = new Uint8Array(prior.length);
    if (token !== "*") {
      for (let j = 0; j < file.length; j++) if (file[j] === token) next[j + 1] = prior[j]!;
    } else {
      const globstar = pattern[i + 1] === "*";
      while (pattern[i + 1] === "*") i++;
      const dirs = globstar && pattern[i + 1] === "/";
      if (dirs) i++;
      let reachable = 0;
      for (let j = 0; j <= file.length; j++) {
        next[j] = prior[j]! || (reachable && (!dirs || file[j - 1] === "/") ? 1 : 0);
        reachable = (reachable || prior[j]!) && (globstar || file[j] !== "/") ? 1 : 0;
      }
    }
    prior = next;
  }
  return prior[file.length] === 1;
}

function matchesRule(pattern: string, touched: readonly string[]): boolean {
  if (pattern.length > 1024 || (pattern.match(/[,{}]/g)?.length ?? 0) > 16) return false;
  const skeleton = pattern.replace(/\{[\w.-]+(?:,[\w.-]+)*\}/g, "x");
  if (/[{}]/.test(skeleton)) return false;
  if ((skeleton.match(/\*+/g)?.length ?? 0) > 1) {
    const segments = skeleton.split("/");
    if ((skeleton.match(/\*\*/g)?.length ?? 0) > 1 || segments.some(segment =>
      segment !== "**" && (segment.match(/\*/g)?.length ?? 0) > 1)) {
      const alternatives = /\{([\w.-]+(?:,[\w.-]+)*)\}/.exec(pattern);
      if (alternatives) return alternatives[1]!.split(",").some(option => matchesRule(pattern.replace(alternatives[0], option), touched));
      return !/[?\[\]]/.test(pattern) && touched.some(file => matchStarPattern(pattern, file));
    }
    // Only plain positive classes can guarantee that an apparent separator is not inside a class.
    if (/[\[\]]/.test(skeleton.replace(/\[[\w.-]+\]/g, "x"))) return false;
  }
  return matchGlob(pattern, touched).length > 0;
}

export function loadInstructionFiles(options: InstructionFileOptions) {
  const workspace = path.resolve(options.workspaceRoot);
  const root = real(workspace);
  // The configured directory may itself be an alias, but the exception is for its literal leaf only.
  const home = options.homeDir === undefined ? undefined : path.resolve(real(options.homeDir) ?? options.homeDir, "AGENTS.md");
  const perFile = limit(options.maxFileChars, 8_000);
  const maxBytes = Math.min(MAX_READ_BYTES, 4 * (4096 + perFile));
  const base: Budget = { remaining: limit(options.maxTotalChars, 24_000), bytes: MAX_SCAN_BYTES, visits: 0, seen: new Set(), active: new Set() };
  const sources: InstructionFileSource[] = [];
  const relative = (file: string) => path.relative(root ?? workspace, file).split(path.sep).join("/");
  // Instruction text comes only from .md, .mdc and .txt files outside dotenv files and the paths chat file tools deny
  // (.git, .omega, .ssh, secrets at any depth, and the home credential stores). Each named path is checked.
  function policy(...files: string[]): Skip | undefined {
    const parts = files.map(candidate => path.relative(root!, candidate).split(path.sep)), { names, stores } = forbiddenPaths();
    if (parts.some(list => list.some(part => names.has(part.toLowerCase())) || /^\.env(?:\..*)?$|\.env$/i.test(list.at(-1)!)) || files.some(candidate => stores.some(store => inside(store, candidate.toLowerCase())))) {
      return "secret or internal file";
    }
    return parts.every(list => /\.(?:md|mdc|txt)$/i.test(list.at(-1)!)) ? undefined : "not an instruction file";
  }
  // A missing or outside import target is left to load(), which refuses outside paths.
  function importRefusal(file: string): Skip | undefined {
    const target = real(file);
    if (!root || !target || !inside(root, file) || !inside(root, target)) return undefined;
    return policy(file, target) ?? (linked(target) ? "hard-linked file" : undefined);
  }
  function load(file: string, location: Location, budget: Budget, out: InstructionFileSource[], depth = 0, cap = Math.min(perFile, budget.remaining), touched?: readonly string[]): Raw | undefined {
    const shown = () => ({ layer: printable(location.layer), path: printable(location.path) });
    const skip = (omittedReason: Skip) => { out.push({ ...shown(), included: false, chars: 0, omittedReason }); return undefined; };
    const user = depth === 0 && location.layer === "user";
    if (!user && (!root || !inside(root, file))) return skip("outside the workspace");
    if (!user && !options.trusted) return skip("not trusted");
    const target = real(file);
    if (!target) return undefined;
    if (user ? target !== home : !inside(root!, target)) return skip("outside the workspace");
    // Check the target that is opened: an import by both names, a linked root file or rule by its target, and no hard link.
    const refused = user ? undefined : (depth ? policy(file, target) : target !== file ? policy(target) : undefined) ?? (linked(target) ? "hard-linked file" : undefined);
    if (refused) return skip(refused);
    if (depth > 4) return skip("imports deeper than 4 levels");
    if (budget.seen.has(target) || budget.active.has(target)) return skip("already imported");
    if (!budget.bytes || budget.visits++ >= MAX_ENTRIES) return skip("over the size cap");
    if (!cap && !touched) return skip("over the size cap");
    let raw = readPrefix(target, maxBytes, budget, !user);
    if (!raw) return undefined;
    if (touched) {
      const rule = ruleBody(raw);
      if (rule.paths) {
        if (!rule.paths.some(g => matchesRule(g, touched))) return undefined;
        location = { ...location, layer: `${location.layer} (paths: ${rule.paths.join(", ")})` };
      }
      raw = rule.body;
      if (!cap) return skip("over the size cap");
    }
    budget.active.add(target);
    const receipt: InstructionFileSource = { ...shown(), included: true, chars: 0 };
    out.push(receipt);
    // Without directives retain the legacy character count and avoid splitting into lines.
    const hasImports = /^@\S/m.test(raw.text);
    let text = hasImports ? "" : raw.text;
    let truncated = raw.truncated;
    let partial = false;
    // Remove leading blank lines but retain indentation: an indented @line is not a directive.
    // Never interpret an incomplete directive at the end of a bounded read.
    const lines = hasImports ? raw.text.replace(/^(?:[^\S\n]*\n)+/, "").split("\n") : [];
    // Fenced code is literal text: an @ line inside a ``` or ~~~ fence is not a directive.
    let fence: string | undefined;
    for (const [index, line] of lines.entries()) {
      if (index) text += "\n";
      if (text.length > cap) { truncated = true; break; }
      const found = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      // A backtick fence's info string has no backtick (else the line is an inline code span).
      const marker = found && !(found[1]![0] === "`" && found[2]!.includes("`")) ? found : undefined;
      if (fence) {
        if (marker && marker[1]![0] === fence[0] && marker[1]!.length >= fence.length && /^[ \t]*$/.test(marker[2]!)) fence = undefined;
        text += line;
        continue;
      }
      if (marker) { fence = marker[1]; text += line; continue; }
      const directive = /^@([^\s].*)$/.exec(line);
      if (!directive || (index === lines.length - 1 && raw.truncated)) { text += line; continue; }
      if (budget.visits >= MAX_ENTRIES || out.length >= MAX_ENTRIES) { truncated = true; break; }
      const ref = directive[1]!;
      const child = path.resolve(path.dirname(file), ref);
      const childPath = relative(child);
      const from = { path: childPath, layer: `import ${childPath} (from ${location.path})` };
      if (path.isAbsolute(ref)) { out.push({ ...from, layer: printable(from.layer), path: printable(from.path), included: false, chars: 0, omittedReason: "outside the workspace" }); text += line; continue; }
      const refused = importRefusal(child);
      // A refused reference is not read; its receipt names it and the line stays as text.
      if (refused) { out.push({ layer: printable(from.layer), path: printable(from.path), included: false, chars: 0, omittedReason: refused }); text += line; continue; }
      const receipts = out.length;
      const imported = load(child, from, budget, out, depth + 1, cap - text.length);
      const skipped = imported ? undefined : out[receipts]?.omittedReason;
      if (imported) { text += imported.text; truncated ||= imported.truncated; partial ||= imported.partial === true; }
      // No instruction file in the workspace answers the reference: the line is literal text.
      else if (out.length === receipts || skipped === "outside the workspace") text += line;
      if (skipped === "over the size cap" || skipped === "imports deeper than 4 levels") partial = true;
    }
    text = text.trim();
    receipt.chars = text.length;
    if (text.length > cap) { text = text.slice(0, cap).trimEnd(); truncated = true; }
    if (truncated) receipt.truncated = true;
    budget.active.delete(target);
    // Only a full include counts as imported; a partial one may load again where budget is left.
    if (!truncated && !partial) budget.seen.add(target);
    if (!depth) {
      if (!text && out[out.length - 1] === receipt && !truncated) { out.pop(); return undefined; }
      receipt.content = text;
      budget.remaining -= text.length;
    }
    return { text, truncated, partial };
  }

  if (home !== undefined && present(home)) load(home, { layer: "user", path: home }, base, sources);
  if (root) {
    // The workspace root is the project top, also under a parent git marker: nothing above it is read.
    const cwd = real(path.resolve(workspace, options.cwd));
    const parts = cwd && inside(root, cwd) ? path.relative(root, cwd).split(path.sep).filter(Boolean) : [];
    const exists = (candidate: string) => present(candidate) && existsSync(candidate);
    let folder = root;
    for (const part of ["", ...parts]) {
      folder = path.join(folder, part);
      const top = folder === root;
      // One AGENTS file per folder; at the top, every compatibility file that exists loads after it.
      const own = ["AGENTS.override.md", "AGENTS.md"].map(n => path.join(folder, n)).find(exists);
      const files = [...(own ? [own] : []), ...(top ? [...COMPAT, ...PERSONAL_IDENTITY_FILES].map(n => path.join(folder, n)).filter(exists) : [])];
      const layer = top ? "project" : `folder ${path.relative(root, folder).split(path.sep).join("/")}`;
      for (const file of files) load(file, { layer, path: relative(file) }, base, sources);
    }
    const local = path.join(root, "AGENTS.local.md");
    if (present(local)) load(local, { layer: "local", path: relative(local) }, base, sources);
  }
  function discoverRules(touched: readonly string[], rules: InstructionFileSource[]) {
    if (!root) return;
    const budget = { ...base, seen: new Set(base.seen), active: new Set<string>() };
    for (const namespace of [".omega", ".cursor"]) {
      const rulePath = `${namespace}/rules`;
      const dir = real(path.join(root, rulePath));
      if (!dir) continue;
      if (!inside(root, dir)) {
        rules.push({ layer: `rule ${rulePath}`, path: rulePath, included: false, chars: 0, omittedReason: "outside the workspace" });
        continue;
      }
      for (const name of ruleNames(dir, namespace === ".cursor")) {
        const file = path.join(root, namespace, "rules", name);
        load(file, { layer: `rule ${name}`, path: relative(file) }, budget, rules, 0, Math.min(perFile, budget.remaining), touched);
      }
    }
  }
  // Withheld rule names are static receipts; never read untrusted rule bodies to determine scope.
  if (!options.trusted) discoverRules([], sources);
  return { sources, rulesFor(touchedPaths: readonly string[]): InstructionFileSource[] {
    if (!options.trusted) return [];
    const touched = touchedPaths.map(p => path.resolve(workspace, p)).filter(p => inside(workspace, p)).map(p => path.relative(workspace, p).split(path.sep).join("/"));
    const rules: InstructionFileSource[] = [];
    discoverRules(touched, rules);
    return rules;
  } };
}

// The list chat file tools deny: protected names at any depth, and the home credential stores by absolute path,
// as named and as resolved. Read per check: the home directory comes from the environment.
function forbiddenPaths(): { readonly names: ReadonlySet<string>; readonly stores: readonly string[] } {
  const forbidden = chatForbiddenPaths();
  return {
    names: new Set(forbidden.filter(entry => !path.isAbsolute(entry)).map(entry => entry.toLowerCase())),
    stores: forbidden.filter(entry => path.isAbsolute(entry)).flatMap(entry => [entry, real(entry) ?? entry]).map(entry => entry.toLowerCase())
  };
}
