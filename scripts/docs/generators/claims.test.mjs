import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { a4Tree } from "../gates/_fixture-a4.mjs";
import { CLAIMS_FILE, computeClaims, cookbookTimeoutSeconds, fixVersionTokens, literalCount, renderClaims } from "./claims.mjs";

const GENERATOR = fileURLToPath(new URL("./claims.mjs", import.meta.url));
const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));

/** A tree holding every registry the claims generator reads. */
const REGISTRIES = {
  "package.json": JSON.stringify({ packageManager: "pnpm@10.12.1", scripts: { "docs:cookbooks": "node examples/cookbook/run-all.mjs", "docs:snippets": "node scripts/run-snippets.mjs" } }),
  ".github/workflows/ci.yml": ["jobs:", "  verify:", "    steps:", "      - uses: actions/setup-node@v4", "        with:", "          node-version: 22", "      - run: pnpm docs:cookbooks", "      - run: pnpm docs:snippets", ""].join("\n"),
  ".github/workflows/nightly.yml": 'jobs:\n  n:\n    steps:\n      - uses: actions/setup-node@v4\n        with:\n          node-version: "22"\n',
  // A pinned patch release counts as its major; a matrix expression is not a version.
  ".github/workflows/security.yml": "jobs:\n  s:\n    steps:\n      - uses: actions/setup-node@v4\n        with:\n          node-version: 22.23.3\n  lines:\n    strategy:\n      matrix:\n        node: [\"24\", \"26\"]\n    steps:\n      - uses: actions/setup-node@v4\n        with:\n          node-version: ${{ matrix.node }}\n",
  "packages/core/package.json": JSON.stringify({ name: "@omega/core", version: "0.0.1", engines: { node: ">=20" }, exports: { ".": "./dist/index.js", "./a": "./dist/a.js", "./b": "./dist/b.js" } }),
  "packages/memory/package.json": JSON.stringify({ name: "@omega/memory", version: "0.0.2", engines: { node: ">=20" } }),
  // A folder under packages/ with no package.json is not a package.
  "packages/scratch/notes.md": "not a package\n",
  "packages/sdk/src/surface.ts": 'export const PUBLIC_SDK_VALUE_EXPORTS = [\n  "agent",\n  // "commentedOut",\n  "tool"\n] as const;\n',
  "packages/cli/src/cli-main.ts": [
    "export async function main(argv: string[]): Promise<number> {",
    "  const [command] = argv;",
    '  if (command === "run") return 0;',
    '  if (command === "doctor" || command === "dr") return 0;',
    "  throw new Error(`Unknown command: ${command}`);",
    "}",
    ""
  ].join("\n"),
  "packages/core/src/mcp-registry-catalog.generated.ts": [
    "export const MCP_SERVER_CATALOG: readonly McpCatalogServer[] = Object.freeze([",
    '  { id: "filesystem", description: "Reads {files} and [dirs]", args: ["-y", "x"] },',
    "  // { id: 'commented-out' },",
    '  { id: "git", tags: ["git", "local"] }',
    "]);",
    ""
  ].join("\n"),
  // Three builtIn ids: a template id stands for every region, and a builtIn flag inside a string is not one.
  "packages/core/src/model-list-prices.ts": [
    "export const OMEGA_MODEL_LIST_PRICES: readonly P[] = Object.freeze([",
    '  entry(["vertex:a", "vertex:a@global"], { inputPerMillionUsd: 1 }, V, "Table: a (input, output)", true),',
    "  entry([`vertex:a@${REGION}`], { inputPerMillionUsd: 2 }, V, \"Table: a, regional\", true),",
    '  entry(["vertex-maas:b"],',
    '    { inputPerMillionUsd: 3 }, V, "Table: b", true),',
    '  entry(["plain:c"], PRICE, V, "Table: c, true"),',
    '  entry(claude("d"), PRICE, V, `${ROW}: d`)',
    "]);",
    ""
  ].join("\n"),
  "packages/core/src/memory-vertex-vector-search.ts": "export class VertexVectorSearchMemoryStore {}\n",
  "packages/memory/src/backends/memory-qdrant.ts": "export class QdrantMemoryStore {}\n",
  "packages/memory/src/backends/memory-mysql.ts": "export class MysqlMemoryStore {}\n",
  "packages/memory/src/backends/memory-mysql-client.ts": "export class MysqlClient {}\n",
  "packages/memory/src/backends/memory-mysql-protocol.ts": "export {};\n",
  "packages/memory/src/backends/memory-qdrant.docker.test.ts": "export {};\n",
  "packages/memory/src/backends/memory-pinecone-fake.ts": "export {};\n",
  "packages/memory/src/backends/memory-bolt-packstream.ts": "export {};\n",
  "packages/memory/src/backends/memory-pgvector-candidates.ts": "export {};\n",
  "packages/memory/src/backends/memory-pgvector-scan.ts": "export {};\n",
  "examples/cookbook/02-no-readme/index.mjs": "export {};\n",
  "examples/cookbook/run-all.mjs": "// killed after 90 s\nconst TIMEOUT_MS = 90_000;\n",
  "docs/public-docs/integrations/qdrant.md": "# Qdrant\n<!-- page: type=integration status=ready evidence=daemon -->\n\nA backend.\n",
  "docs/public-docs/tutorials/support-desk.md": "# Support desk\n",
  "packages/cli/src/connect/backend.ts": "export const VENDOR_PROFILES: Record<string, { defaultModel: string }> = {\n  openai: { defaultModel: \"a\" },\n  groq: { defaultModel: \"b\" }\n};\n"
};

test("claims generator: every value is read from its registry", (t) => {
  const root = a4Tree(t, REGISTRIES);
  const claims = computeClaims(root);
  const values = Object.fromEntries(Object.entries(claims).map(([key, claim]) => [key, claim.value]));
  assert.deepEqual(values, {
    "cli-families": "2",
    "connect-vendors": "2",
    "cookbook-recipes": "1",
    "cookbook-timeout-seconds": "90",
    "core-subpaths": "2",
    "integration-pages": "1",
    "mcp-catalog-servers": "2",
    "memory-backends": "3",
    "node-declared": ">=20",
    "node-tested": "22",
    packages: "2",
    "pnpm-version": "10.12.1",
    "priced-models": "3",
    "sdk-values": "2",
    "tutorial-pages": "1",
    "version:@omega/core": "0.0.1",
    "version:@omega/memory": "0.0.2"
  });
  assert.equal(literalCount("export const X = [1, [2, 3], { a: '}' }];", "X"), 3);
});

test("claims generator: --check fails on a missing or stale file and passes once written", (t) => {
  const root = a4Tree(t, REGISTRIES);
  const run = (args) => spawnSync(process.execPath, [GENERATOR, "--root", root, ...args], { encoding: "utf8", env: { ...process.env, NODE_NO_WARNINGS: "1" } });
  assert.equal(run(["--check"]).status, 1);
  assert.equal(run([]).status, 0);
  assert.equal(readFileSync(path.join(root, CLAIMS_FILE), "utf8"), renderClaims(computeClaims(root)));
  assert.equal(run(["--check"]).status, 0);
  assert.equal(run(["--bogus"]).status, 2);
});

// The write run keeps each version:<package> token in docs/public-docs at the version it writes, so a
// release that bumps a package changes the pages' current-version lines with no hand edit.
const TOKENS_PAGE = "docs/public-docs/how-to/versions.md";
const tokenLines = (version) => [
  "# Versions",
  "<!-- page: type=how-to status=ready -->",
  "",
  `Omega's packages are version <!-- n: version:@omega/core -->${version}<!-- /n -->.`,
  `The \`@omega/core\` package is at <!-- n: version:@omega/core --> ${version} <!-- /n -->, which \`omega --version\` prints.`,
  "Write `<!-- n: version:@omega/core -->0.0.1<!-- /n -->` in a page.",
  "An unknown key stays: <!-- n: version:@omega/gone -->0.0.1<!-- /n -->.",
  "A count is not a version: <!-- n: packages -->9<!-- /n --> packages.",
  "",
  "```text",
  "Omega is <!-- n: version:@omega/core -->0.0.1<!-- /n -->.",
  "```",
  "",
  "<!--",
  "Omega is <!-- n: version:@omega/core -->0.0.1<!-- /n -->.",
  "-->",
  ""
];

test("claims generator: the write run sets version tokens outside code and keeps every other byte", (t) => {
  const root = a4Tree(t, {
    ...REGISTRIES,
    [TOKENS_PAGE]: tokenLines("0.0.0").join("\r\n"),
    "docs/public-docs/reference/generated.md": "# Generated\n> Generated by `scripts/docs/generators/claims.mjs`.\n\nAt <!-- n: version:@omega/core -->0.0.0<!-- /n -->.\n"
  });
  const run = (args) => spawnSync(process.execPath, [GENERATOR, "--root", root, ...args], { encoding: "utf8", env: { ...process.env, NODE_NO_WARNINGS: "1" } });
  const page = () => readFileSync(path.join(root, TOKENS_PAGE), "utf8");
  // Fences, inline code, multi-line comments, unknown keys, count tokens and line endings stay as written.
  const expected = (version) => {
    const lines = tokenLines("0.0.0");
    lines[3] = lines[3].replace("0.0.0", version);
    lines[4] = lines[4].replace("0.0.0", version);
    return lines.join("\r\n");
  };

  assert.equal(run(["--check"]).status, 1);
  const first = run([]);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /wrote docs\/public-docs\/how-to\/versions\.md/);
  assert.equal(page(), expected("0.0.1"));
  assert.match(readFileSync(path.join(root, "docs/public-docs/reference/generated.md"), "utf8"), /-->0\.0\.0<!--/);
  assert.equal(run(["--check"]).status, 0);

  // A release bumps the package: the next write run carries the new version into the page.
  const manifest = path.join(root, "packages/core/package.json");
  writeFileSync(manifest, readFileSync(manifest, "utf8").replace('"version":"0.0.1"', '"version":"0.1.0"'));
  const stale = run(["--check"]);
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /how-to\/versions\.md has a version token/);
  assert.equal(run([]).status, 0);
  assert.equal(page(), expected("0.1.0"));
  assert.equal(JSON.parse(readFileSync(path.join(root, CLAIMS_FILE), "utf8")).claims["version:@omega/core"].value, "0.1.0");

  // A second run changes nothing.
  const again = run([]);
  assert.equal(again.status, 0);
  assert.doesNotMatch(again.stdout, /wrote/);
  assert.equal(run(["--check"]).status, 0);
});

test("claims generator: fixVersionTokens leaves a page with current tokens unchanged", () => {
  const claims = { "version:@omega/cli": { value: "1.0.1" } };
  const text = "Builds `@future-agi/omega` at <!-- n: version:@omega/cli -->1.0.1<!-- /n -->, see `omega --version`.\n";
  assert.equal(fixVersionTokens(text, claims), text);
  assert.equal(fixVersionTokens(text.replace("1.0.1<", "1.0.0<"), claims), text);
});

test("claims generator: the cookbook runner's TIMEOUT_MS is read in whole seconds", () => {
  assert.equal(cookbookTimeoutSeconds("const HERE = 1;\nconst TIMEOUT_MS = 240_000;\n"), 240);
  assert.equal(cookbookTimeoutSeconds("const TIMEOUT_MS = 120000;"), 120);
  assert.throws(() => cookbookTimeoutSeconds("const OTHER_MS = 1000;"), /no `const TIMEOUT_MS/);
  assert.throws(() => cookbookTimeoutSeconds("const TIMEOUT_MS = 1_500;"), /not a whole number of seconds/);
});

function stripHtmlComments(text) {
  let out = "";
  let pos = 0;
  while (pos < text.length) {
    const start = text.indexOf("<!--", pos);
    if (start === -1) {
      out += text.slice(pos);
      break;
    }
    out += text.slice(pos, start);
    const end = text.indexOf("-->", start + 4);
    if (end === -1) {
      out += text.slice(start);
      break;
    }
    pos = end + 3;
  }
  return out;
}

// The cookbook README said 120 s while run-all.mjs kills a test file after 240 s.
test("cookbook README states the runner's per-file limit through the cookbook-timeout-seconds token", () => {
  const seconds = String(cookbookTimeoutSeconds(readFileSync(path.join(REPO_ROOT, "examples/cookbook/run-all.mjs"), "utf8")));
  const readme = readFileSync(path.join(REPO_ROOT, "examples/cookbook/README.md"), "utf8");
  const tokens = [...readme.matchAll(/<!--\s*n:\s*cookbook-timeout-seconds\s*-->(.*?)<!--\s*\/n\s*-->/g)].map((match) => match[1].trim());
  assert.ok(tokens.length > 0, "examples/cookbook/README.md has no <!-- n: cookbook-timeout-seconds --> token");
  for (const token of tokens) assert.equal(token, seconds, `README token says ${token} s; run-all.mjs TIMEOUT_MS is ${seconds} s`);
  const untokenized = stripHtmlComments(readme).match(/\b\d+-second limit per file/g) ?? [];
  assert.deepEqual(untokenized.filter((text) => !text.startsWith(`${seconds}-`)), [], "a typed per-file limit differs from run-all.mjs");
  const claims = JSON.parse(readFileSync(path.join(REPO_ROOT, CLAIMS_FILE), "utf8")).claims;
  assert.equal(claims["cookbook-timeout-seconds"]?.value, seconds, `${CLAIMS_FILE} is stale for cookbook-timeout-seconds`);
});
