import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { loadDistribution } from "./coordinates.mjs";
import { stageCli } from "./stage-npm.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

async function makeFakeRepo(includeNodeRuntime) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-cli-bridge-gate-"));
  const cliDir = path.join(dir, "packages/cli");
  const bundleDir = path.join(cliDir, "dist-bundle");
  await mkdir(path.join(bundleDir, "python-bridge/omega_bridge/adapters"), { recursive: true });
  await writeFile(path.join(dir, "LICENSE"), "Apache-2.0\n", "utf8");
  await writeFile(path.join(cliDir, "package.json"), JSON.stringify({ name: "@omega/cli", version: "1.0.1", license: "Apache-2.0" }), "utf8");
  await writeFile(path.join(cliDir, "README.md"), "# Omega CLI\n", "utf8");
  await writeFile(path.join(bundleDir, "omega.mjs"), "console.log(\"ok\");\n", "utf8");
  await writeFile(path.join(bundleDir, "omega-launch.cjs"), "#!/usr/bin/env node\nrequire(\"./omega.mjs\");\n", "utf8");
  await writeFile(path.join(bundleDir, "THIRD-PARTY-NOTICES"), "Third-Party Notices\n".repeat(10), "utf8");
  await writeFile(path.join(bundleDir, "python-bridge/omega_bridge/bootstrap.py"), "# bootstrap\n", "utf8");
  await writeFile(path.join(bundleDir, "python-bridge/omega_bridge/_orjson_compat.py"), "# orjson compat\n", "utf8");
  await writeFile(path.join(bundleDir, "python-bridge/omega_bridge/adapters/langgraph.py"), "# langgraph\n", "utf8");
  const files = ["omega.mjs", "omega-launch.cjs", "THIRD-PARTY-NOTICES", "python-bridge"];
  if (includeNodeRuntime) {
    await mkdir(path.join(bundleDir, "node_runtime/adapters"), { recursive: true });
    await writeFile(path.join(bundleDir, "node_runtime/runtime.mjs"), "export {};\n", "utf8");
    await writeFile(path.join(bundleDir, "node_runtime/registry.mjs"), "export {};\n", "utf8");
    await writeFile(path.join(bundleDir, "node_runtime/adapters/langgraph-js.js"), "export {};\n", "utf8");
    await writeFile(path.join(bundleDir, "node_runtime/adapters/vercel-ai.js"), "export {};\n", "utf8");
    await writeFile(path.join(bundleDir, "node_runtime/adapters/mastra.js"), "export {};\n", "utf8");
    files.push("node_runtime");
  }
  await writeFile(path.join(bundleDir, "package.json"), JSON.stringify({
    name: "@omega/cli",
    version: "1.0.1",
    type: "module",
    bin: { omega: "omega-launch.cjs" },
    files
  }), "utf8");
  return dir;
}

test("stageCli rejects a CLI bundle that omits node_runtime/", async () => {
  const dist = loadDistribution();
  const fakeRepo = await makeFakeRepo(false);
  const outDir = path.join(fakeRepo, "out");
  try {
    await assert.rejects(
      () => stageCli(dist, { repoRoot: fakeRepo, version: "1.0.2", outDir }),
      /node_runtime/
    );
  } finally {
    await rm(fakeRepo, { recursive: true, force: true });
  }
});

test("stageCli accepts a CLI bundle that ships both node_runtime/ and python-bridge/", async () => {
  const dist = loadDistribution();
  const fakeRepo = await makeFakeRepo(true);
  const outDir = path.join(fakeRepo, "out");
  try {
    const staged = await stageCli(dist, { repoRoot: fakeRepo, version: "1.0.2", outDir });
    assert.equal(staged.workspace, "@omega/cli");
  } finally {
    await rm(fakeRepo, { recursive: true, force: true });
  }
});
