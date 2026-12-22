import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

test("documented connector-catalog one-liner prints exact 400 OSS connectors and 2,235 typed tools", () => {
  const snippet =
    'import("@future-agi/omega-core/connector-catalog").then((m) => { const s = m.getEnterpriseConnectorCatalog().stats(); console.log(JSON.stringify({ connectors: s.connectorCount, nativeRest: s.nativeApiConnectorCount, mcpRemote: s.mcpRemoteConnectorCount, mcpLocal: s.mcpLocalConnectorCount, tools: s.toolCount })); })';
  const stdout = execFileSync(process.execPath, ["-e", snippet], {
    cwd: ROOT,
    encoding: "utf8",
  }).trim();
  const stats = JSON.parse(stdout);
  assert.deepEqual(stats, {
    connectors: 400,
    nativeRest: 171,
    mcpRemote: 227,
    mcpLocal: 2,
    tools: 2235,
  });
});

test("README links 400/2,235/-82.04% and 10M+ claims to their docs pages and matches cookbook recipe count", () => {
  const readme = readFileSync(path.join(ROOT, "README.md"), "utf8");
  const cookbookReadme = readFileSync(path.join(ROOT, "examples/cookbook/README.md"), "utf8");
  assert.ok(
    readme.includes(
      "docs/public-docs/reference/connector-catalog.md#sdk-enterprise-connector-catalog-and-virtual-mcp-router",
    ),
    "README must link OSS connector catalog & virtual MCP router claims to connector-catalog.md",
  );
  assert.ok(
    readme.includes("docs/public-docs/memory/benchmarks.md#opt-in-reconstructive-mode"),
    "README must link 10M+-token horizon / opt-in Omega Memory claims to memory/benchmarks.md",
  );

  const actualRecipes = readdirSync(path.join(ROOT, "examples/cookbook"), {
    withFileTypes: true,
  }).filter((entry) => entry.isDirectory() && /^\d{2}-/.test(entry.name)).length;
  const readmeMatch = readme.match(/<!-- n: cookbook-recipes -->(\d+)<!-- \/n -->/);
  const cookbookMatch = cookbookReadme.match(/<!-- n: cookbook-recipes -->(\d+)<!-- \/n -->/);
  assert.ok(readmeMatch, "README must carry cookbook-recipes count token");
  assert.ok(cookbookMatch, "examples/cookbook/README.md must carry cookbook-recipes count token");
  assert.equal(Number(readmeMatch[1]), actualRecipes);
  assert.equal(Number(cookbookMatch[1]), actualRecipes);
});
