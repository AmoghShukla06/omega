import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  DOCKER_IMAGE_SIZE_BUDGETS_BYTES,
  checkDockerfileBudgets,
  evaluateImageSizes,
  inspectDockerImageSize,
} from "./docker-image-budget.mjs";

const MIB = 1024 * 1024;
const readRepoFile = (relativePath) => readFileSync(new URL(`../../${relativePath}`, import.meta.url), "utf8");
const UV_IMAGE = "ghcr.io/astral-sh/uv:0.13.10";
const OMEGA_SANDBOX_IMAGE = "ghcr.io/future-agi/omega-sandbox:latest";

test("managed images keep approved user-space tool installs writable", () => {
  const sandboxDockerfile = readRepoFile("docker/sandbox.Dockerfile");
  const agentDockerfile = readRepoFile("packages/core/provisioners/machine-images/omega-agent.Dockerfile");
  const providerTypes = readRepoFile("packages/core/src/harness-os/sandbox-docker/types.ts");
  const installDocs = readRepoFile("docs/public-docs/how-to/tools/run-commands-in-a-sandbox.md");

  for (const [dockerfile, toolsRoot] of [[sandboxDockerfile, "/workspace/.omega-tools"], [agentDockerfile, "/home/omega/.omega-tools"]]) {
    assert.ok(dockerfile.includes(`COPY --from=${UV_IMAGE} /uv /uvx /usr/local/bin/`));
    assert.match(dockerfile, /python3-venv/);
    assert.ok(dockerfile.includes(`UV_TOOL_DIR=${toolsRoot}/tools`));
    assert.ok(dockerfile.includes(`UV_TOOL_BIN_DIR=${toolsRoot}/bin`));
    assert.ok(dockerfile.includes(`UV_CACHE_DIR=${toolsRoot}/cache`));
    assert.ok(dockerfile.includes(`PATH=${toolsRoot}/bin:`));
  }
  assert.ok(providerTypes.includes(`DEFAULT_CONTAINER_IMAGE = "${OMEGA_SANDBOX_IMAGE}"`));
  assert.match(installDocs, /uv tool install ruff/);
  assert.match(installDocs, /normal command-approval gate/);
});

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
