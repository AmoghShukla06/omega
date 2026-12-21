#!/usr/bin/env node
/**
 * @module generators/claims
 *
 * `scripts/docs/claims.json`: the counts and versions prose may state, each read from the file
 * that defines it (A4.10 generator `claims.mjs`, QA-04). A page writes a number as a count token,
 * `<!-- n: <key> -->30<!-- /n -->`, and the `generated-claims` gate checks the token against this
 * file, so a count in prose can only be the count the code has.
 *
 *   memory-backends       backend drivers: packages/memory/src/backends/memory-*.ts, minus tests,
 *                         in-process fakes, wire helpers (-client, -protocol, -frames, -bson,
 *                         bolt-packstream) and a driver's read helpers (-candidates, -scan), plus
 *                         @omega/core's Vertex AI Vector Search driver
 *                         (packages/core/src/memory-vertex-vector-search.ts)
 *   cookbook-recipes      examples/cookbook/<nn>-<slug>/ folders with a README.md
 *   cookbook-timeout-seconds  the per-file limit of the cookbook runner, in seconds: `TIMEOUT_MS`
 *                         of examples/cookbook/run-all.mjs divided by 1000
 *   cli-families          families in the CLI's main() dispatch (packages/cli/src/cli-main.ts,
 *                         read with generate-cli-reference.mjs's reader)
 *   mcp-catalog-servers   entries of MCP_SERVER_CATALOG (packages/core/src/mcp-registry-catalog.generated.ts)
 *   priced-models         the exact ids of the builtIn entries of OMEGA_MODEL_LIST_PRICES
 *                         (packages/core/src/model-list-prices.ts): the keys of OMEGA_KNOWN_MODEL_PRICES,
 *                         which spend-budget.ts derives from them (a `...@<region>` template id is not one)
 *   integration-pages     docs/public-docs pages whose line-2 metadata says type=integration
 *   tutorial-pages        docs/public-docs/tutorials/*.md pages (one app built step by step each)
 *   connect-vendors       keys of VENDOR_PROFILES (packages/cli/src/connect/backend.ts): the model
 *                         vendors `omega login` and `omega chat --backend` connect to
 *   node-tested           the Node majors of every literal `node-version:` in .github/workflows/*.yml
 *                         (a pinned release such as 22.23.3 counts as 22; an expression such as
 *                         `${{ matrix.node }}` is not a version and is not counted: which matrix lines
 *                         are tested is release/support-matrix.json's, kept by check-support-matrix.mjs)
 *   node-declared         every `engines.node` in packages/*\/package.json
 *   packages              the workspace packages: folders under packages/ whose package.json has a
 *                         `name` (pnpm-workspace.yaml lists packages/*)
 *   core-subpaths         `exports` keys of packages/core/package.json other than "."
 *   sdk-values            entries of PUBLIC_SDK_VALUE_EXPORTS (packages/sdk/src/surface.ts), the
 *                         values @omega/sdk exports (its surface test checks they are exactly these)
 *   pnpm-version          the root package.json `packageManager`
 *   version:<package>     each workspace package's `version`, except the internal packages
 *                         (scripts/lib/internal-packages.mjs), which no page may name
 *
 * Every value is a string, compared as written. The file is data for the gate, sorted by key,
 * with no date in it, so regenerating an unchanged tree changes nothing.
 *
 * The write run also rewrites the text of every `<!-- n: version:<package> -->X<!-- /n -->` token in
 * docs/public-docs to the value it writes, so a release that bumps a package's version changes the
 * pages' current-version lines with no hand edit. A token in a code fence, an inline code span or a
 * multi-line comment, a token on a generated page and a token whose key claims.json lacks are left
 * as they are; every other byte of the page is kept.
 *
 *   node scripts/docs/generators/claims.mjs            write scripts/docs/claims.json and the version tokens
 *   node scripts/docs/generators/claims.mjs --check    exit 1 when the file or a version token is stale or missing
 *   [--root <dir>]                                     read and write another tree (tests)
 *
 * Exit codes: 0 written or current; 1 stale (--check); 2 bad arguments or an unreadable source.
 */

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scanMarkdown } from "../../check-public-docs.mjs";
import { isInternalPackageDir } from "../../lib/internal-packages.mjs";
import { isGenerated, stripInlineCode } from "../gates/_page.mjs";
import { TOKEN } from "../gates/generated-claims.mjs";
import { readDispatchFamilies } from "../generate-cli-reference.mjs";

export const CLAIMS_FILE = "scripts/docs/claims.json";
export const DOCS_DIR = "docs/public-docs";
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const WIRE_HELPER = /(?:-client|-protocol|-frames|-bson|-fake|-candidates|-scan)\.ts$|^memory-bolt-packstream\.ts$|\.test\.ts$/;

const read = (root, relative) => {
  try {
    return readFileSync(path.join(root, relative), "utf8");
  } catch {
    return null;
  }
};
const list = (root, relative) => {
  try {
    return readdirSync(path.join(root, relative), { withFileTypes: true });
  } catch {
    return [];
  }
};

/**
 * Top-level entries of the literal that opens at `open` (index of `[` or `{`): the start index
 * of each element for an array, of each key for an object. Strings, templates and comments are
 * skipped, so a brace inside a description does not count.
 */
export function topLevelEntries(source, open) {
  const closing = source[open] === "[" ? "]" : "}";
  const starts = [];
  let depth = 0;
  let expecting = true;
  for (let index = open; index < source.length; index += 1) {
    const character = source[index];
    if (character === '"' || character === "'" || character === "`") {
      if (depth === 1 && expecting) (starts.push(index), (expecting = false));
      for (index += 1; index < source.length && source[index] !== character; index += source[index] === "\\" ? 2 : 1);
      continue;
    }
    if (character === "/" && source[index + 1] === "/") {
      index = source.indexOf("\n", index);
      if (index < 0) break;
      continue;
    }
    if (character === "/" && source[index + 1] === "*") {
      index = source.indexOf("*/", index) + 1;
      continue;
    }
    if (character === "[" || character === "{" || character === "(") {
      if (depth === 1 && expecting) (starts.push(index), (expecting = false));
      depth += 1;
      continue;
    }
    if (character === "]" || character === "}" || character === ")") {
      depth -= 1;
      if (depth === 0 && character === closing) return starts;
      continue;
    }
    if (depth === 1 && character === ",") expecting = true;
    else if (depth === 1 && expecting && /[\w$]/.test(character)) (starts.push(index), (expecting = false));
  }
  throw new Error("unterminated literal");
}

/**
 * The exact provider ids of the `builtIn` entries of `OMEGA_MODEL_LIST_PRICES`: each top-level `entry(...)` call whose
 * last argument is `true`, counting the double-quoted ids of its first array (a template id such as
 * `vertex:m@${VERTEX_REGION_PLACEHOLDER}` stands for every region and is not one).
 */
export function builtInPriceIdCount(source, name = "OMEGA_MODEL_LIST_PRICES") {
  const declaration = new RegExp(`export\\s+const\\s+${name}\\b[^=]*=`).exec(source);
  if (!declaration) throw new Error(`no \`export const ${name}\``);
  const after = declaration.index + declaration[0].length;
  const open = after + source.slice(after).search(/\[/);
  let count = 0;
  for (const start of topLevelEntries(source, open)) {
    const call = callText(source, start);
    if (call === undefined || !/,\s*true\s*\)$/.test(call)) continue;
    const ids = /^entry\(\s*\[([^\]]*)\]/.exec(call);
    if (ids) count += [...ids[1].matchAll(/"[^"]*"/g)].length;
  }
  return count;
}

/** The text of the call that starts at `start` (`fn(...)`), through its closing parenthesis; strings are skipped. */
function callText(source, start) {
  const open = source.indexOf("(", start);
  if (open < 0 || !/^[\w$.]+$/.test(source.slice(start, open))) return undefined;
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    const character = source[index];
    if (character === '"' || character === "'" || character === "`") {
      for (index += 1; index < source.length && source[index] !== character; index += source[index] === "\\" ? 2 : 1);
      continue;
    }
    if (character === "(" || character === "[" || character === "{") depth += 1;
    else if (character === ")" || character === "]" || character === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(start, index + 1);
    }
  }
  return undefined;
}

/** Entries of the literal assigned to `name` (the first `[` or `{` after `name`'s `=`). */
export function literalCount(source, name) {
  const declaration = new RegExp(`export\\s+const\\s+${name}\\b[^=]*=`).exec(source);
  if (!declaration) throw new Error(`no \`export const ${name}\``);
  const after = declaration.index + declaration[0].length;
  const open = source.slice(after).search(/[[{]/);
  if (open < 0) throw new Error(`\`${name}\` is not an array or object literal`);
  return topLevelEntries(source, after + open).length;
}

function memoryBackends(root) {
  const drivers = list(root, "packages/memory/src/backends").filter((entry) => entry.isFile() && /^memory-.+\.ts$/.test(entry.name) && !WIRE_HELPER.test(entry.name));
  return drivers.length + (existsSync(path.join(root, "packages/core/src/memory-vertex-vector-search.ts")) ? 1 : 0);
}

function integrationPages(root, relative = "docs/public-docs") {
  let count = 0;
  for (const entry of list(root, relative)) {
    const child = `${relative}/${entry.name}`;
    if (entry.isDirectory() && !/^[._]/.test(entry.name) && entry.name !== "node_modules") count += integrationPages(root, child);
    else if (entry.isFile() && entry.name.endsWith(".md")) {
      const second = (read(root, child) ?? "").split("\n")[1] ?? "";
      if (/^<!--\s*page:[^>]*\btype=integration\b/.test(second.trim())) count += 1;
    }
  }
  return count;
}

/** Seconds from the cookbook runner's `const TIMEOUT_MS = <n>;` (digit separators allowed). Throws when absent or not whole seconds. */
export function cookbookTimeoutSeconds(source) {
  const match = /^const\s+TIMEOUT_MS\s*=\s*([\d_]+)\s*;/m.exec(source);
  if (!match) throw new Error("examples/cookbook/run-all.mjs has no `const TIMEOUT_MS = <number>;`");
  const ms = Number(match[1].replace(/_/g, ""));
  if (!Number.isSafeInteger(ms) || ms <= 0 || ms % 1000 !== 0) throw new Error(`examples/cookbook/run-all.mjs TIMEOUT_MS (${match[1]}) is not a whole number of seconds`);
  return ms / 1000;
}

const distinct = (values) => [...new Set(values.filter(Boolean).map(String))].sort().join(", ");

/** `{ key: { value, noun?, from } }` for the tree at `root`. Throws when a source is unreadable. */
export function computeClaims(root = REPO_ROOT) {
  const need = (relative) => {
    const text = read(root, relative);
    if (text === null) throw new Error(`${relative} is missing`);
    return text;
  };
  const claims = {
    "memory-backends": { value: String(memoryBackends(root)), noun: "backends", from: "packages/memory/src/backends/memory-*.ts drivers + packages/core/src/memory-vertex-vector-search.ts" },
    "cookbook-recipes": {
      value: String(list(root, "examples/cookbook").filter((entry) => entry.isDirectory() && /^\d{2}-[a-z0-9-]+$/.test(entry.name) && existsSync(path.join(root, "examples/cookbook", entry.name, "README.md"))).length),
      noun: "recipes",
      from: "examples/cookbook/<nn>-<slug>/README.md"
    },
    "cli-families": { value: String(readDispatchFamilies(need("packages/cli/src/cli-main.ts")).length), noun: "families", from: "packages/cli/src/cli-main.ts main() dispatch" },
    "mcp-catalog-servers": { value: String(literalCount(need("packages/core/src/mcp-registry-catalog.generated.ts"), "MCP_SERVER_CATALOG")), noun: "servers", from: "packages/core/src/mcp-registry-catalog.generated.ts MCP_SERVER_CATALOG" },
    "priced-models": { value: String(builtInPriceIdCount(need("packages/core/src/model-list-prices.ts"))), noun: "models", from: "packages/core/src/model-list-prices.ts OMEGA_MODEL_LIST_PRICES builtIn ids (OMEGA_KNOWN_MODEL_PRICES)" },
    "integration-pages": { value: String(integrationPages(root)), noun: "pages", from: "docs/public-docs/**/*.md with type=integration" },
    "tutorial-pages": {
      value: String(list(root, "docs/public-docs/tutorials").filter((entry) => entry.isFile() && entry.name.endsWith(".md") && entry.name !== "index.md").length),
      noun: "tutorials",
      from: "docs/public-docs/tutorials/*.md"
    },
    "connect-vendors": {
      value: String(
        literalCount(
          read(root, "packages/cli/src/connect/vendor-metadata.ts") ?? need("packages/cli/src/connect/backend.ts"),
          "VENDOR_PROFILES"
        )
      ),
      noun: "vendors",
      from: "packages/cli/src/connect/vendor-metadata.ts VENDOR_PROFILES"
    }
  };
  const workflows = list(root, ".github/workflows").filter((entry) => entry.isFile() && /\.ya?ml$/.test(entry.name));
  const nodeVersions = workflows
    .flatMap((entry) => [...(read(root, `.github/workflows/${entry.name}`) ?? "").matchAll(/node-version:\s*["']?([^"'\s#]+)/g)].map((match) => match[1]))
    .filter((version) => !version.startsWith("${{"))
    .map((version) => (/^\d+(\.|$)/.test(version) ? version.split(".")[0] : version));
  claims["node-tested"] = { value: distinct(nodeVersions), from: ".github/workflows/*.yml node-version" };
  const manifests = list(root, "packages")
    .filter((entry) => entry.isDirectory() && !isInternalPackageDir(entry.name))
    .map((entry) => {
      try {
        return JSON.parse(read(root, `packages/${entry.name}/package.json`) ?? "null");
      } catch {
        return null;
      }
    })
    .filter((manifest) => manifest?.name);
  claims["node-declared"] = { value: distinct(manifests.map((manifest) => manifest.engines?.node)), from: "packages/*/package.json engines.node" };
  claims.packages = { value: String(manifests.length), noun: "packages", from: "packages/*/package.json with a name" };
  const core = manifests.find((manifest) => manifest.name === "@omega/core");
  if (core?.exports && typeof core.exports === "object") {
    claims["core-subpaths"] = { value: String(Object.keys(core.exports).filter((key) => key !== ".").length), noun: "subpaths", from: "packages/core/package.json exports" };
  }
  const runner = read(root, "examples/cookbook/run-all.mjs");
  if (runner !== null) claims["cookbook-timeout-seconds"] = { value: String(cookbookTimeoutSeconds(runner)), noun: "seconds", from: "examples/cookbook/run-all.mjs TIMEOUT_MS" };
  const surface = read(root, "packages/sdk/src/surface.ts");
  if (surface !== null) claims["sdk-values"] = { value: String(literalCount(surface, "PUBLIC_SDK_VALUE_EXPORTS")), noun: "values", from: "packages/sdk/src/surface.ts PUBLIC_SDK_VALUE_EXPORTS" };
  const rootManifest = JSON.parse(need("package.json"));
  const pnpm = /^pnpm@(.+)$/.exec(rootManifest.packageManager ?? "");
  if (pnpm) claims["pnpm-version"] = { value: pnpm[1], from: "package.json packageManager" };
  for (const manifest of manifests) if (manifest.version) claims[`version:${manifest.name}`] = { value: String(manifest.version), from: `${manifest.name} package.json version` };
  return Object.fromEntries(Object.entries(claims).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)));
}

/** The file's text for a set of claims. */
export function renderClaims(claims) {
  const document = {
    $comment: `Generated by scripts/docs/generators/claims.mjs; do not edit. A page states one of these values with <!-- n: <key> -->value<!-- /n -->, and the generated-claims docs gate checks it.`,
    claims
  };
  return `${JSON.stringify(document, null, 2)}\n`;
}

/**
 * `text` with the text of each `version:<package>` token set to the value `claims` holds for its key.
 * Tokens in a code fence, an inline code span or a multi-line comment, on a generated page, or with a
 * key `claims` lacks, are kept; so is the whitespace around a token's value, and every other byte.
 */
export function fixVersionTokens(text, claims) {
  const lines = text.split("\n");
  if (isGenerated(lines)) return text;
  const scan = scanMarkdown(text);
  return lines
    .map((line, index) => {
      if (scan.inFence[index] || scan.inComment[index] || !line.includes("version:")) return line;
      const code = stripInlineCode(line);
      return line.replace(TOKEN, (match, key, inner, offset) => {
        const claim = claims[key];
        if (!key.startsWith("version:") || !claim || code.slice(offset, offset + 4) !== "<!--") return match;
        const [, before, value, after] = /^(\s*)(.*?)(\s*)$/.exec(inner);
        if (value === String(claim.value)) return match;
        const head = match.slice(0, match.indexOf("-->") + 3);
        return `${head}${before}${claim.value}${after}${match.slice(head.length + inner.length)}`;
      });
    })
    .join("\n");
}

/** Markdown files under docs/public-docs, repository-relative. */
function docsPages(root, relative = DOCS_DIR) {
  return list(root, relative).flatMap((entry) => {
    const child = `${relative}/${entry.name}`;
    if (entry.isDirectory()) return /^[._]/.test(entry.name) || entry.name === "node_modules" ? [] : docsPages(root, child);
    return entry.isFile() && entry.name.endsWith(".md") ? [child] : [];
  });
}

/** `[{ file, text }]`: the docs pages whose version tokens `claims` would change, with their new text. */
export function staleVersionPages(root, claims) {
  const out = [];
  for (const file of docsPages(root)) {
    const current = read(root, file);
    if (current === null || !current.includes("version:")) continue;
    const text = fixVersionTokens(current, claims);
    if (text !== current) out.push({ file, text });
  }
  return out;
}

function main(argv) {
  let root = REPO_ROOT;
  let check = false;
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--check") check = true;
    else if (argv[index] === "--root" && argv[index + 1]) root = path.resolve(argv[(index += 1)]);
    else {
      process.stderr.write(`unknown argument: ${argv[index]}\nusage: node scripts/docs/generators/claims.mjs [--check] [--root <dir>]\n`);
      return 2;
    }
  }
  let claims;
  let text;
  try {
    claims = computeClaims(root);
    text = renderClaims(claims);
  } catch (error) {
    process.stderr.write(`claims: ${error.message}\n`);
    return 2;
  }
  const file = path.join(root, CLAIMS_FILE);
  const current = read(root, CLAIMS_FILE);
  const pages = staleVersionPages(root, claims);
  if (check) {
    const stale = pages.map((page) => `${page.file} has a version token that is not the value ${CLAIMS_FILE} holds`);
    if (current !== text) stale.unshift(`${CLAIMS_FILE} is ${current === null ? "missing" : "stale"}`);
    if (stale.length === 0) {
      process.stdout.write(`${CLAIMS_FILE} and the docs version tokens are current\n`);
      return 0;
    }
    process.stderr.write(`${stale.join("\n")}\nrun node scripts/docs/generators/claims.mjs\n`);
    return 1;
  }
  if (current !== text) writeFileSync(file, text);
  process.stdout.write(`${current === text ? "unchanged" : "wrote"} ${CLAIMS_FILE}\n`);
  for (const page of pages) {
    writeFileSync(path.join(root, page.file), page.text);
    process.stdout.write(`wrote ${page.file}\n`);
  }
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
