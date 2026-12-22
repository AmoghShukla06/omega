import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { DEFAULT_MATRIX_PATH, loadMatrixSpec } from "./check-framework-deploy-matrix.mjs";
import {
  resolveStarterDir,
  STARTER_REGISTRY,
  verifyStarter,
  verifyStarterMissingSecret,
} from "./starter-harness.mjs";

const EXACT_NPM_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;
const EXACT_PYPI_PIN = /^[a-z0-9._-]+==\d+\.\d+\.\d+(?:[a-z0-9._-]*)?$/iu;

test("all 12 runnable framework starters declare pinned framework deps, real imports, and match matrix-results.json", () => {
  assert.equal(STARTER_REGISTRY.length, 12);
  const spec = loadMatrixSpec(DEFAULT_MATRIX_PATH);
  for (const starter of STARTER_REGISTRY) {
    const dir = resolveStarterDir(starter);
    const manifestPath = path.join(dir, "omega.studio.json");
    assert.ok(existsSync(manifestPath), `missing manifest for ${starter.id}`);
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    assert.ok(Array.isArray(manifest.bridge?.command) && manifest.bridge.command.length >= 2);
    for (const secretName of starter.requiredSecrets) {
      assert.ok(
        manifest.bridge?.env?.includes(secretName),
        `${starter.id} bridge.env must declare ${secretName}`,
      );
    }
    const baseUrlEnv = starter.baseUrlEnv ?? "OPENAI_BASE_URL";
    assert.ok(
      manifest.bridge?.env?.includes(baseUrlEnv),
      `${starter.id} bridge.env must declare ${baseUrlEnv}`,
    );

    const depManifestPath = path.join(dir, starter.manifestFile);
    assert.ok(existsSync(depManifestPath), `missing ${starter.manifestFile} for ${starter.id}`);
    if (starter.runtime === "node") {
      const pkg = JSON.parse(readFileSync(depManifestPath, "utf8"));
      const deps = pkg.dependencies ?? {};
      for (const expectedPkg of starter.expectedPackages) {
        const version = deps[expectedPkg];
        assert.equal(
          typeof version,
          "string",
          `${starter.id} package.json must declare ${expectedPkg}`,
        );
        assert.match(
          version,
          EXACT_NPM_VERSION,
          `${starter.id} must pin exact version for ${expectedPkg} (got ${version})`,
        );
      }
      const entryText = readFileSync(path.join(dir, "server.mjs"), "utf8");
      assert.ok(
        !entryText.includes("fetch("),
        `${starter.id} must invoke real framework API, not raw fetch()`,
      );
    } else {
      const reqLines = readFileSync(depManifestPath, "utf8")
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !line.startsWith("#"));
      assert.ok(reqLines.length > 0, `${starter.id} requirements.txt must not be empty`);
      for (const line of reqLines) {
        assert.match(
          line,
          EXACT_PYPI_PIN,
          `${starter.id} requirements.txt must use exact == pin (got ${line})`,
        );
      }
      for (const expectedPkg of starter.expectedPackages) {
        assert.ok(
          reqLines.some((line) => line.toLowerCase().startsWith(`${expectedPkg.toLowerCase()}==`)),
          `${starter.id} requirements.txt must pin ${expectedPkg}`,
        );
      }
      const entryText = readFileSync(path.join(dir, "server.py"), "utf8");
      assert.ok(
        !entryText.includes("urllib.request"),
        `${starter.id} must invoke real framework API, not stdlib urllib.request`,
      );
    }
  }
  const specStarters = spec.starters ?? [];
  assert.equal(specStarters.length, STARTER_REGISTRY.length);
  for (const starter of STARTER_REGISTRY) {
    const row = specStarters.find((s) => s.id === starter.id);
    assert.ok(row, `matrix-results.json missing starter ${starter.id}`);
    assert.equal(row.starterDir, starter.starterDir);
    assert.equal(row.starterVerified, true);
    assert.equal(row.liveVerified, false);
    assert.equal(row.liveStatus, "Not yet");
  }
});

for (const starter of STARTER_REGISTRY) {
  test(`starter ${starter.id} deploys via real deployLocalDocker --secret forwarding, invokes real framework, and answers /studio/v1`, async () => {
    const result = await verifyStarter(starter);
    assert.equal(result.passed, true, JSON.stringify(result));
    assert.equal(result.secretsAccepted, true);
    assert.equal(result.secretForwardedByNameOnly, true);
    assert.equal(result.undeclaredSecretWithheld, true);
    assert.equal(result.recordLeakFree, true);
    assert.equal(result.runtimeMatched, true);
    assert.equal(result.runtime, starter.expectedRuntime);
    assert.equal(result.healthStatus, 200);
    assert.equal(result.entryReady, true);
    assert.equal(result.runStatus, "succeeded");
    assert.ok(result.modelCalls >= 1, `expected modelCalls >= 1, got ${result.modelCalls}`);
    assert.ok(
      result.providerCalls >= 3,
      `expected >=3 provider calls, got ${result.providerCalls}`,
    );
    assert.equal(result.providerAuthMatched, true);
    assert.equal(result.replayPreserved, true);
    assert.match(result.outputText, /OK from mock provider/);
  });
}

for (const starter of STARTER_REGISTRY) {
  const primarySecret = starter.requiredSecrets[0] ?? "OPENAI_API_KEY";
  test(`starter ${starter.id} fails closed when ${primarySecret} secret is omitted in real deploy pipeline (0 provider calls)`, async () => {
    const result = await verifyStarterMissingSecret(starter);
    assert.equal(result.cliRefusedMissingSecret, true, JSON.stringify(result));
    assert.equal(result.secretAbsentFromContainer, true, JSON.stringify(result));
    assert.equal(result.failedClosed, true, JSON.stringify(result));
    assert.equal(result.providerCalls, 0);
  });
}
