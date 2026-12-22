import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { loadDistribution } from "./release/coordinates.mjs";
import { REVIEWED_COMPUTED_IMPORTS } from "./release/runtime-imports.mjs";
import { stageLibrary, stagedRuntimeLoads } from "./release/stage-npm.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const distribution = loadDistribution();
for (const name of readdirSync(path.join(root, "packages"))) {
  const dir = path.join(root, "packages", name);
  if (!existsSync(path.join(dir, "package.json"))) continue;
  const manifest = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
  // The bundled CLI has its own launcher and stageCli tests; it never uses stageLibrary.
  if (!manifest.bin || manifest.name === distribution.ship.cli) continue;
  test(`${manifest.name}: release staging includes standalone bin launchers`, async (t) => {
    const scratch = mkdtempSync(path.join(tmpdir(), "omega-bin-stage-"));
    t.after(() => rmSync(scratch, { recursive: true, force: true }));
    const pkg = path.join(scratch, "packages", name);
    mkdirSync(path.join(pkg, "dist"), { recursive: true });
    cpSync(path.join(dir, "bin"), path.join(pkg, "bin"), { recursive: true });
    writeFileSync(path.join(scratch, "LICENSE"), "Apache-2.0\n");
    // Staging builds the registry page from the package's own README and refuses a package without one.
    cpSync(path.join(dir, "README.md"), path.join(pkg, "README.md"));
    writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ ...manifest, dependencies: {} }));
    for (const bin of Object.values(manifest.bin)) {
      const target = readFileSync(path.join(dir, bin), "utf8").match(/await import\("(\.\.\/dist\/[^"/]+\.js)"\)/)?.[1];
      assert.ok(target);
      const command = path.resolve(pkg, "bin", target);
      // The runtime-load check requires each reviewed computed import to be present at its line, so the stand-in has it too.
      const lines = [];
      for (const entry of REVIEWED_COMPUTED_IMPORTS) {
        if (entry.artifact !== manifest.name || path.join(pkg, entry.file ?? "") !== command) continue;
        while (lines.length < entry.line - 1) lines.push("");
        lines.push(`export const reviewed${entry.line} = (${entry.argument}) => ${entry.call}(${entry.argument});`);
      }
      writeFileSync(command, [...lines, 'console.log("staged command executed");', ""].join("\n"));
    }
    const staged = await stageLibrary(distribution, { repoRoot: scratch, workspaceName: manifest.name, version: "0.0.1", outDir: path.join(scratch, "stage") });
    const shipped = JSON.parse(readFileSync(path.join(staged.stageDir, "package.json"), "utf8"));
    assert.ok(shipped.files.includes("bin"));
    assert.deepEqual(shipped.bin, manifest.bin);
    assert.deepEqual((await stagedRuntimeLoads(staged.stageDir, { artifact: manifest.name })).problems, []);
    for (const bin of Object.values(shipped.bin)) {
      const run = spawnSync(process.execPath, [path.join(staged.stageDir, bin)], { cwd: scratch, encoding: "utf8" });
      assert.equal(run.status, 0, run.stderr);
      assert.equal(run.stdout, "staged command executed\n");
    }
  });
}
