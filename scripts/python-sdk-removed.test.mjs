import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = fileURLToPath(new URL("../", import.meta.url));
const ignored = new Set([".git", ".omega", "node_modules", "dist", "build", "__pycache__"]);

// The client and the bridge may name an extra, as in `./sdks/python/omega_client[langgraph]`.
const installs = /\b(?:pip3?\s+install|uv\s+(?:pip\s+install|add))\b[^\n]*(?:\b(?:omega-agents|futureagi-omega|omega_agents|futureagi_omega)\b|sdks\/python(?!\/omega_(?:client|bridge)(?:\[[A-Za-z0-9,._-]+\])?(?:\/|["'`\s]|$)))/;

function* files(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (ignored.has(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* files(path);
    else if (entry.isFile()) yield path;
  }
}

test("the release tree does not contain the retired Python SDK", () => {
  assert.deepEqual(existsSync(join(root, "sdks", "python")) ? readdirSync(join(root, "sdks", "python")).filter((name) => !["omega_client", "omega_bridge"].includes(name)) : [], []);
});

test("shipped docs, READMEs and examples do not install or import the retired Python SDK", () => {
  const violations = [];
  for (const path of files(root)) {
    const name = relative(root, path).replaceAll("\\", "/");
    const doc = name.startsWith("docs/") && /\.(?:md|mdx|rst|txt)$/.test(name);
    if (!doc && !/(?:^|\/)README(?:\.[^/]*)?$/i.test(name) && !name.startsWith("examples/")) continue;
    const text = readFileSync(path, "utf8").replace(/\\\r?\n/g, " ");
    const imports = /\b(?:from|import)\s+omega_agents\b/;
    if (installs.test(text) || imports.test(text)) violations.push(name);
  }
  assert.deepEqual(violations, [], "retired Python SDK usage remains");
});

test("the install pattern accepts the client and the bridge and refuses the retired SDK", () => {
  for (const line of [
    'pip install "omega-client[langgraph]"',
    'python3 -m pip install "./sdks/python/omega_client[langgraph]"',
    "pip install ./sdks/python/omega_client",
    "uv pip install -e sdks/python/omega_bridge/",
  ]) assert.equal(installs.test(line), false, line);
  for (const line of [
    "pip install omega-agents",
    'pip install "omega-agents[langgraph]"',
    "uv add futureagi_omega",
    "pip install ./sdks/python",
    'pip install "./sdks/python[langgraph]"',
    'pip install "./sdks/python/omega_agents[langgraph]"',
    "pip install ./sdks/python/omega_client_old",
    'pip install "./sdks/python/omega_client[langgraph]" "./sdks/python[langgraph]"',
    'pip install "./sdks/python/omega_client[langgraph]" omega-agents',
    'pip install "./sdks/python/omega_client[langgraph]old"',
  ]) assert.equal(installs.test(line), true, line);
});

test("core exports no parity helper for the retired Python models (row 25, PYRM-R1)", () => {
  assert.equal(existsSync(join(root, "packages", "core", "src", "sdk-python-parity.ts")), false, "the Python-model parity module is gone");
  const index = readFileSync(join(root, "packages", "core", "src", "index.ts"), "utf8");
  assert.equal(/^\s*export\b[^\n]*sdk-python-parity/m.test(index), false, "core's index does not export it");
});
