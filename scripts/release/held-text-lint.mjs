// The staged-text lint: no published file sends a reader to a name a third party holds, writes code or
// a package under one into a user's project, or points at the internal repository.
//
// npm's `@omega` scope and PyPI's `omega-agents` (import package `omega_agents`) belong to unrelated
// third parties. Staging (stage-npm.mjs) maps every module specifier and every shipped package name in
// prose to its published name; this lint reads what was staged, every text file of every package, and
// fails the release on anything left:
//   - an install instruction for a held name, anywhere (SQUAT_INSTRUCTIONS);
//   - a link to the internal repository, anywhere (INTERNAL_REPOSITORY);
//   - a URL on a Future AGI-looking host outside the zones Future AGI holds (coordinates.mjs OWNED_ZONES),
//     anywhere: such a name (futureagi.dev has no NS record) is one anyone could register and serve;
//   - in Markdown and plain text, any held name at all, apart from the one warning stagedReadme writes;
//   - in JSON (package.json: description, keywords), any held name in any key or value;
//   - in JavaScript and declaration files: a held mention a reader sees (a comment, or a string with
//     whitespace) that staging could not map (a wildcard such as `@omega/*`); a sentence that warns about
//     third-party names but names a published package (the mapping turned a warning upside down); code
//     or a dependency under a held name inside a string (HELD_CODE, PYTHON_HELD_CODE); and install
//     guidance as data: a held name as a `packageHint`-like property, or as the `name` of a generated
//     package manifest.
// A bare name or label in a string ("@omega/core" as an OpenTelemetry scope, a provenance id) is data
// a consumer may key on, and is left alone unless one of those shapes holds it.
//
// HELD_TEXT_OWED lists reviewed instances another lane owns. Each must match exactly as often as it
// says, so a fixed one has to be removed and a new one cannot hide under it.

import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { isOwnedHost, loadDistribution } from "./coordinates.mjs";
import { GUIDANCE_KEYS, collectComments, commentRanges, isSourceFile, loadTypeScript, parse } from "./rewrite-specifiers.mjs";

/** The one sentence about held names a published file may carry: stagedReadme's warning, once per README. */
export const HELD_NAME_WARNING = "The `@omega/*` names on the public npm registry and `omega-agents` on PyPI belong to unrelated third parties: do not install them.";

/** Any mention of a held name: an npm name, wildcard or ellipsis under `@omega/`, or the PyPI name. */
const HELD_MENTION = /@omega\/[\w*….{]|omega_agents|(?<![\w/-])omega-agents(?![\w./-])/i;
const HELD_NPM_MENTION = /@omega\/[\w*….{]/;

/** Internal Omega repositories, as URLs or bare slugs, not scoped npm coordinates. */
const INTERNAL_REPOSITORY = /(?<!@)\bfuture-agi\/omega[\w.-]*/;
const REFERENCE_BOUNDARY = /[\s"'`<>]/;
/** The images docker-publish.yml pushes to GHCR: `ghcr.io/future-agi/omega-sandbox` names an image, not a repository. */
const PUBLISHED_IMAGE = /^ghcr\.io\/future-agi\/omega-(?:server|studio|cli|sandbox|computer)(?![\w.-])/;

/** Validate the whole reference, never a public slug embedded in a foreign URL or an escaping path. */
function isPublicRepositoryReference(text, match, repository) {
  if (!repository) return false;
  const slug = repository.pathname.slice(1);
  // A sibling elsewhere in the same token is still an internal reference.
  if (match[0].replace(/\.+$/, "").replace(/\.git$/, "") !== slug) return false;
  let start = match.index;
  let end = start + match[0].length;
  while (start > 0 && !REFERENCE_BOUNDARY.test(text[start - 1])) start--;
  while (end < text.length && !REFERENCE_BOUNDARY.test(text[end])) end++;
  let reference = text.slice(start, end);
  // Markdown wrappers may precede a URL. Keep the FIRST authority, including any parentheses in
  // its path: a later public slug must not become a bare reference when a URL contains '(' or '['.
  const authority = /[a-z][a-z0-9+.-]*:\/\/|\/\/|git@[^:\s"'`<>]+:/.exec(reference);
  if (authority && authority.index < match.index - start) reference = reference.slice(authority.index);
  else reference = reference.replace(/^[([{]+/, "");
  reference = reference.replace(/[)\]}.;,]+$/, "");
  // Expand only complete recognized Git shorthands; preserve all authority and path information.
  if (reference.startsWith("git+https://")) reference = reference.slice(4);
  else if (reference.startsWith("git@")) reference = reference.replace(/^git@([^:]+):/, "ssh://git@$1/");
  else if (reference.startsWith("//")) reference = `https:${reference}`;
  else if (reference.startsWith(`${repository.host}/`)) reference = `https://${reference}`;
  else if (reference.startsWith(`${repository.host}:`)) reference = `https://${repository.host}/${reference.slice(repository.host.length + 1)}`;
  else if (reference.startsWith(slug)) reference = `https://${repository.host}/${reference}`;
  try {
    const url = new URL(reference);
    if (url.password) return false;
    const isGitHubRaw = repository.host === "github.com" && url.protocol === "https:" && url.host === "raw.githubusercontent.com";
    if (!isGitHubRaw && (!["https:", "ssh:"].includes(url.protocol) || url.host !== repository.host)) return false;
    if (url.username && !(url.protocol === "ssh:" && url.username === "git")) return false;
    // URL resolves dot segments (including percent-encoded ones) before identity is compared.
    const [, owner, name] = url.pathname.split("/");
    return `${owner}/${isGitHubRaw ? name : name?.replace(/\.git$/, "")}` === slug;
  } catch {
    return false;
  }
}

/** An http(s) URL whose host names Future AGI; unownedZoneUrls keeps those not on a zone it holds. */
const FUTUREAGI_URL = /\bhttps?:\/\/([A-Za-z0-9.-]*future-?agi[A-Za-z0-9.-]*)/gi;

/** URLs in `text` on a Future AGI-looking host outside OWNED_ZONES, as { index, url }. */
export function unownedZoneUrls(text) {
  return [...text.matchAll(FUTUREAGI_URL)].filter((match) => !isOwnedHost(match[1])).map((match) => ({ index: match.index, url: match[0] }));
}

/** Install instructions for names we must never send a reader to. */
const SQUAT_INSTRUCTIONS = [
  /\b(?:npm|pnpm|yarn|bun)\s+(?:i|install|add)\b[^\n`]*?@omega\//,
  /\bnpx\s+(?:-y\s+|--yes\s+)?@omega\//,
  /\bpip3?\s+install\b[^\n`]*\bomega[-_]agents\b/i,
  /\buv\s+(?:pip\s+install|add)\b[^\n`]*\bomega[-_]agents\b/i
];

/**
 * Code or a dependency under a held npm name inside a string a command writes into a user's project
 * (possibly escaped): `from "@omega/x"`, `import("@omega/x")`, `require("@omega/x")`, `"@omega/x": "..."`.
 */
const HELD_CODE = [
  /\bfrom\s*\\?["'`]@omega\/[a-z0-9-]+/,
  /\b(?:import|require)\s*\(\s*\\?["'`]@omega\//,
  /\\?["']@omega\/[a-z0-9-]+\\?["']\s*:\s*\\?["']/
];

/** The same for Python: an import of, a project named for, or a path into the held import package. */
const PYTHON_HELD_CODE = [
  /\b(?:from|import)\s+omega_agents\b/,
  /\binclude\s*=\s*\[[^\]\n]*omega_agents/,
  /\bname\s*=\s*\\?["']omega[-_]agents\\?["']/,
  /(?:^|[/\\"'`])omega_agents\//
];

// GUIDANCE_KEYS (rewrite-specifiers.mjs): properties whose value is install guidance; staging maps shipped names in them.
/** Keys that make an object literal with a `name` a package manifest a command writes out. */
const MANIFEST_KEYS = new Set(["private", "exports", "scripts", "main", "module", "types", "bin", "files", "dependencies", "devDependencies", "peerDependencies"]);
const HELD_PACKAGE_VALUE = /^@omega\/|^omega[-_]agents$/i;

/** A sentence that warns about third-party names. */
const WARNING_WORDS = /third[- ]part|someone else|unrelated|stranger|squat|not ours|do not install|never install/i;

/**
 * Reviewed instances owned by another lane, each matched `count` times in its package (default 1).
 * `file` is a regular expression over the staged path (bundle chunk names carry a content hash; the bundler
 * may emit the Hub command's text in its own `hub-command-*` chunk or in a shared `chunk-*`, and the exact
 * `count` still binds every instance).
 */
export const HELD_TEXT_OWED = Object.freeze([]);

/** Install instructions or code-shaped uses of a held name in `text`, as matched strings (no comment handling). */
export function heldNameUses(text) {
  return [...SQUAT_INSTRUCTIONS, ...HELD_CODE, ...PYTHON_HELD_CODE].flatMap((pattern) => [...text.matchAll(new RegExp(pattern.source, `${pattern.flags.replace("g", "")}g`))].map((match) => match[0]));
}

/** `text` with every comment replaced by spaces (newlines kept, so offsets and line numbers hold). */
export function blankComments(text, file, ts = loadTypeScript()) {
  return blank(text, commentRanges(text, file, ts));
}

/** The Studio page's built browser assets (served over HTTP, sized in asset-manifest.json). */
export function isBrowserAsset(file) {
  return file.startsWith("studio-ui-app/") || file.startsWith("dist/app/");
}

async function walk(dir, base = dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(full, base)));
    else if (entry.isFile()) out.push(path.relative(base, full).split(path.sep).join("/"));
  }
  return out.sort();
}

const lineOf = (text, index) => text.slice(0, index).split("\n").length;
const snippet = (text, index, length) => text.slice(Math.max(0, text.lastIndexOf("\n", index) + 1), Math.min(text.length, (text.indexOf("\n", index + length) + 1 || text.length + 1) - 1)).trim().slice(0, 160);

/** Sentences of a prose segment (comment, string or Markdown). */
function sentences(text) {
  return text.split(/(?<=[.!?])\s+|\n\s*\n|\n\s*(?:[-*]|\d+\.)\s+/);
}

function inverted(text, scope) {
  return sentences(text).find((sentence) => sentence.includes(`${scope}/omega`) && WARNING_WORDS.test(sentence));
}

/**
 * One parse of a JavaScript or declaration file: what a reader sees (every comment, and every string
 * or template part with whitespace that names a held or a published package), and install guidance
 * held as data (`packageHint: "@omega/core"`, a generated package manifest named under a held name).
 */
function readSource(text, file, scope, ts) {
  const source = parse(text, file, ts, true);
  const strings = [];
  const guidance = [];
  const keyOf = (property) => (property.name && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) ? property.name.text : undefined);
  const heldValue = (node) => node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && HELD_PACKAGE_VALUE.test(node.text);
  const visit = (node) => {
    const literal = ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node);
    if (literal && /\s/.test(node.text) && (node.text.includes("@omega/") || node.text.includes(`${scope}/omega`))) strings.push({ start: node.getStart(source), end: node.getEnd() });
    if (ts.isObjectLiteralExpression(node)) {
      const keys = new Set(node.properties.map(keyOf).filter(Boolean));
      for (const property of node.properties) {
        if (!ts.isPropertyAssignment(property) || !heldValue(property.initializer)) continue;
        const key = keyOf(property);
        if (GUIDANCE_KEYS.has(key)) guidance.push({ rule: "held-guidance", index: property.getStart(source), match: `${key}: ${property.initializer.getText(source)}` });
        else if (key === "name" && [...keys].some((other) => MANIFEST_KEYS.has(other))) guidance.push({ rule: "held-generated-package", index: property.getStart(source), match: `name: ${property.initializer.getText(source)}` });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { comments: collectComments(text, source, ts), strings, guidance };
}

function blank(text, ranges) {
  if (ranges.length === 0) return text;
  const chars = text.split("");
  for (const { start, end } of ranges) for (let index = start; index < end; index += 1) if (chars[index] !== "\n") chars[index] = " ";
  return chars.join("");
}

function jsonStrings(value, at = "$") {
  if (typeof value === "string") return [{ at, value }];
  if (Array.isArray(value)) return value.flatMap((item, index) => jsonStrings(item, `${at}[${index}]`));
  if (value && typeof value === "object") return Object.entries(value).flatMap(([key, item]) => [{ at: `${at} key`, value: key }, ...jsonStrings(item, `${at}.${key}`)]);
  return [];
}

/** Every finding in one staged file, as { rule, line, match } (owed entries not yet applied). */
export function lintText(file, text, { scope = "@futureagi", ts = loadTypeScript(), commands = [], distribution = loadDistribution() } = {}) {
  const found = [];
  const add = (rule, index, match) => found.push({ rule, line: lineOf(text, index), match });
  const internal = new RegExp(INTERNAL_REPOSITORY.source, "g");
  const publicRepository = distribution.links?.repository ? new URL(distribution.links.repository) : undefined;
  for (const match of text.matchAll(internal)) {
    const image = match.index - "ghcr.io/".length;
    if (image >= 0 && !/[\w.-]/.test(text[image - 1] ?? "") && PUBLISHED_IMAGE.test(text.slice(image, match.index + match[0].length))) continue;
    if (!isPublicRepositoryReference(text, match, publicRepository)) add("internal-repository", match.index, snippet(text, match.index, match[0].length));
  }
  for (const { index, url } of unownedZoneUrls(text)) add("unowned-zone-url", index, url);
  for (const pattern of SQUAT_INSTRUCTIONS) for (const match of text.matchAll(new RegExp(pattern.source, `${pattern.flags}g`))) add("install-instruction", match.index, match[0].slice(0, 80));

  if (/\.(md|markdown|txt)$/i.test(file)) {
    let prose = text;
    if (path.posix.basename(file) === "README.md" && prose.includes(HELD_NAME_WARNING)) prose = prose.replace(HELD_NAME_WARNING, " ".repeat(HELD_NAME_WARNING.length));
    for (const match of prose.matchAll(new RegExp(HELD_MENTION.source, "gi"))) {
      // A declared executable is not the unrelated Python distribution. Permit only a command
      // invocation at the beginning of a line, never pip/npm install guidance or Python imports.
      const lineStart = prose.lastIndexOf('\n', match.index) + 1;
      const command = commands.includes(match[0]) && /^\s*$/.test(prose.slice(lineStart, match.index)) && /^(?:\s+--|\s*$)/.test(prose.slice(match.index + match[0].length).split('\n')[0]);
      if (!command) add("held-mention-in-prose", match.index, snippet(prose, match.index, match[0].length));
    }
    for (const sentence of sentences(prose)) if (sentence.includes(`${scope}/omega`) && WARNING_WORDS.test(sentence)) add("inverted-warning", prose.indexOf(sentence), sentence.slice(0, 160));
    return found;
  }
  if (/\.json$/i.test(file)) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      if (/(?:^|\/)template\//.test(file)) {
        const templateText = text.replace(/:\s*\{\{[a-zA-Z0-9_.-]+\}\}/g, ': "__TEMPLATE__"');
        try {
          parsed = JSON.parse(templateText);
        } catch {
          add("unreadable-json", 0, String(error.message).slice(0, 80));
          return found;
        }
      } else {
        add("unreadable-json", 0, String(error.message).slice(0, 80));
        return found;
      }
    }
    for (const { at, value } of jsonStrings(parsed)) {
      const declaredBin = file === 'package.json' && at === '$.bin key' && commands.includes(value);
      if (!declaredBin && HELD_MENTION.test(value)) add("held-mention-in-json", text.indexOf(value), `${at}: ${value.slice(0, 120)}`);
    }
    return found;
  }
  if (!isSourceFile(file)) return found;

  if (!HELD_MENTION.test(text) && !text.includes(`${scope}/omega`)) return found;
  const read = readSource(text, file, scope, ts);
  for (const range of [...read.comments, ...read.strings]) {
    const segment = text.slice(range.start, range.end);
    if (HELD_NPM_MENTION.test(segment)) add("unmapped-held-mention", range.start, segment.replace(/\s+/g, " ").slice(0, 160));
    const sentence = inverted(segment, scope);
    if (sentence) add("inverted-warning", range.start, sentence.replace(/\s+/g, " ").slice(0, 160));
  }
  if (/@omega\/|omega[-_]agents/i.test(text)) {
    const code = blank(text, read.comments);
    for (const pattern of [...HELD_CODE, ...PYTHON_HELD_CODE]) for (const match of code.matchAll(new RegExp(pattern.source, "g"))) add("held-code", match.index, match[0].slice(0, 80));
    for (const entry of read.guidance) add(entry.rule, entry.index, entry.match);
  }
  return found;
}

/**
 * Lint one staged package. `workspace` is its workspace name (owed entries are per package); `scope`
 * is the published npm scope. Returns problem lines; empty means the package may ship.
 */
export async function lintStagedText(stageDir, { workspace, scope = "@futureagi", owed = HELD_TEXT_OWED, distribution = loadDistribution() } = {}) {
  const mine = owed.filter((entry) => entry.package === workspace);
  const hits = new Map(mine.map((entry) => [entry, 0]));
  const problems = [];
  const manifest = JSON.parse(await readFile(path.join(stageDir, 'package.json'), 'utf8').catch((error) => { if (error.code === 'ENOENT') return '{}'; throw error; }));
  const commands = manifest.bin && typeof manifest.bin === 'object' ? Object.keys(manifest.bin) : [];
  for (const file of await walk(stageDir)) {
    if (isBrowserAsset(file)) continue;
    const bytes = await readFile(path.join(stageDir, file));
    if (bytes.includes(0)) continue;
    for (const finding of lintText(file, bytes.toString("utf8"), { scope, commands, distribution })) {
      const known = mine.find((entry) => entry.rule === finding.rule && new RegExp(entry.file).test(file) && finding.match.includes(entry.text));
      if (known) hits.set(known, hits.get(known) + 1);
      else problems.push(`${file}:${finding.line}: ${finding.rule}: "${finding.match}"`);
    }
  }
  for (const [entry, count] of hits) {
    const expected = entry.count ?? 1;
    if (count !== expected) problems.push(`owed entry "${entry.text}" (${entry.rule}, ${entry.owner}) matched ${count} times, not ${expected}; remove a fixed entry from HELD_TEXT_OWED, and never widen one`);
  }
  return problems;
}
