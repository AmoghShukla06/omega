import assert from "node:assert/strict";
import test from "node:test";
import {
  DOCKER_IMAGE_SIZE_BUDGETS_BYTES,
  checkDockerfileBudgets,
  evaluateImageSizes,
  inspectDockerImageSize,
} from "./docker-image-budget.mjs";

const MIB = 1024 * 1024;

test("workspace Dockerfiles enforce prod-only clean node_modules and strip non-runtime artifacts", () => {
  assert.deepEqual(checkDockerfileBudgets(), []);
});

test("evaluateImageSizes enforces the per-image budget and flags an 892 MiB regression", () => {
  const pass = evaluateImageSizes([
    { name: "omega-cli", image: "omega-cli:dev", sizeBytes: 405 * MIB },
    { name: "omega-server", image: "omega-server:dev", sizeBytes: 410 * MIB },
    { name: "omega-studio", image: "omega-studio:dev", sizeBytes: 420 * MIB },
  ]);
  assert.equal(pass.ok, true);
  assert.deepEqual(pass.failures, []);

  const regression = evaluateImageSizes([
    { name: "omega-cli", image: "omega-cli:dev", sizeBytes: 892 * MIB },
  ]);
  assert.equal(regression.ok, false);
  assert.match(regression.failures[0], /892\.0 MiB.*exceeding budget 550\.0 MiB/);
  assert.ok(DOCKER_IMAGE_SIZE_BUDGETS_BYTES["omega-cli"] <= 550 * MIB);
});

test("inspectDockerImageSize parses integer output and rejects non-numeric output", () => {
  assert.equal(
    inspectDockerImageSize("omega-cli:dev", () => ({
      status: 0,
      stdout: "419430400\n",
      stderr: "",
    })),
    419430400,
  );
  assert.throws(
    () =>
      inspectDockerImageSize("omega-cli:dev", () => ({ status: 0, stdout: "bad\n", stderr: "" })),
    /Unexpected docker image size/,
  );
});
