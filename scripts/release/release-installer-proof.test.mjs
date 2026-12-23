// The release installer proof's shape; the proof itself runs the stamped installer from a release build
// (see its header and scripts/release/README.md).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { REPO_ROOT } from "./coordinates.mjs";

const source = readFileSync(path.join(REPO_ROOT, "scripts", "release", "release-installer-proof.mjs"), "utf8");

test("the proof runs the stamped installer the release records, not the in-tree copy or the clone installer", () => {
  assert.ok(source.includes('path.join(releaseDir, "release-server", "install.sh")'));
  assert.ok(source.includes("sha === manifest.installer?.sha256"), "the installer's bytes are checked against MANIFEST.json");
  assert.ok(source.includes('run("sh", [installer]'), "the stamped installer is what installs");
  assert.doesNotMatch(source, /OMEGA_INSTALL_TEST_BUNDLE_DIR/, "the clone installer's test seam is not used");
  assert.ok(source.includes('stampedWith === "" ? stamp === STAMP_LINE && manifest.installer?.stamped === false'), "with no release server configured the proof accepts only the unstamped copy MANIFEST.json records");
  assert.ok(source.includes("OMEGA_RELEASE_BASE_URL: server.url"), "the install names the loopback server, so it does not depend on a stamp");
});

test("the proof checks the generated code, not only the dependency list, and proves the update reads the recorded server", () => {
  for (const leg of [
    "plantHeldNames(path.join(home, \"node_modules\")",
    "positiveControl(",
    "includes(`from ${JSON.stringify(core)}`)",
    'run(process.execPath, ["tools.ts"]',
    'omegaRun(["chat", "--backend", "echo"]',
    'chat.code === 0 && chat.stdout.trim() !== ""',
    'ran.stderr.includes("ERR_MODULE_NOT_FOUND")',
    'omegaRun(["update", "--check"], home)',
    "updated omega ${version} → ${next}",
    "ownerAfter === owner",
    'run("bash", [clone, "uninstall"]'
  ]) {
    assert.ok(source.includes(leg), `release-installer-proof.mjs checks ${leg}`);
  }
  const updateEnv = source.slice(source.indexOf('omegaRun(["update", "--check"]'), source.indexOf('omegaRun(["update", "--check"]') + 80);
  assert.doesNotMatch(updateEnv, /OMEGA_RELEASE_BASE_URL/, "the update leg names no server: it must find the recorded one");
});
