import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = resolve(fileURLToPath(new URL(".", import.meta.url)));
const doctor = resolve(here, "provider-doctor.mjs");

function fakeOmega(path, payload, stderr = "") {
  writeFileSync(path, `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(JSON.stringify(payload))});\nprocess.stderr.write(${JSON.stringify(stderr)});\n`);
  chmodSync(path, 0o755);
}

test("reports stored OpenAI OAuth as credential-ready without treating it as a usable model preflight", () => {
  const root = mkdtempSync(resolve(tmpdir(), "omega-provider-doctor-"));
  const omegaBin = resolve(root, "omega-status");
  const secret = "oauth-token-must-not-appear-in-provider-doctor";
  try {
    fakeOmega(omegaBin, {
      setupOnboarding: {
        credentials: {
          readyBackends: [{ backend: "openai", label: "openai (oauth, stored)", source: "stored" }],
          valuesPrinted: false,
        },
      },
    }, secret);
    const run = spawnSync(process.execPath, [doctor, "--json", "--runs-dir", resolve(root, "runs"), "--corpus", resolve(root, "corpus.json")], {
      cwd: here,
      env: { ...process.env, OMEGA_BIN: omegaBin },
      encoding: "utf8",
    });
    assert.equal(run.status, 0, run.stderr);
    const report = JSON.parse(run.stdout);
    const codex = report.backends.find((backend) => backend.backend === "codex");
    const openai = report.backends.find((backend) => backend.backend === "openai");

    assert.equal(report.overall, "blocked");
    for (const backend of [codex, openai]) {
      assert.equal(backend.latestStatus, "credential-ready");
      assert.equal(backend.category, "credential-ready-no-model-proof");
      assert.deepEqual(backend.localSignals.openAiOauth, {
        verified: true,
        status: "ready",
        vendor: "openai",
        mode: "oauth",
        source: "stored",
        valuesPrinted: false,
        check: "omega-connect-status-v1",
      });
    }
    assert.doesNotMatch(run.stdout, new RegExp(secret, "u"));
    assert.doesNotMatch(run.stderr, new RegExp(secret, "u"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("discovers preflight evidence from TUI_SIM_PREFLIGHT_RUNS_DIR when --runs-dir points to an isolated bench run dir", () => {
  const root = mkdtempSync(resolve(tmpdir(), "omega-provider-doctor-preflight-"));
  const omegaBin = resolve(root, "omega-status");
  const preflightRunsDir = resolve(root, "default-runs");
  const isolatedRunsDir = resolve(root, "bench-run");
  const preflightLabelDir = resolve(preflightRunsDir, "preflight-test");
  try {
    fakeOmega(omegaBin, { setupOnboarding: { credentials: { readyBackends: [] } } });
    mkdirSync(preflightLabelDir, { recursive: true });
    mkdirSync(isolatedRunsDir, { recursive: true });
    writeFileSync(
      resolve(preflightLabelDir, "preflight.json"),
      JSON.stringify({
        label: "preflight-test",
        ok: true,
        usableBackends: ["openrouter"],
        results: [
          {
            backend: "openrouter",
            summary: { taskOk: true, uiOk: true, reason: "preflight ok" },
            diag: { providerError: false, answerPreview: "OMEGA_PREFLIGHT_OK" },
          },
        ],
      }),
    );
    const run = spawnSync(
      process.execPath,
      [doctor, "--json", "--runs-dir", isolatedRunsDir, "--corpus", resolve(root, "corpus.json")],
      {
        cwd: here,
        env: { ...process.env, OMEGA_BIN: omegaBin, TUI_SIM_PREFLIGHT_RUNS_DIR: preflightRunsDir },
        encoding: "utf8",
      },
    );
    assert.equal(run.status, 0, run.stderr);
    const report = JSON.parse(run.stdout);
    const openrouter = report.backends.find((backend) => backend.backend === "openrouter");
    assert.equal(report.overall, "ready");
    assert.ok(report.latestUsableNonMock.includes("openrouter"));
    assert.equal(openrouter.category, "usable");
    assert.equal(openrouter.latestStatus, "pass");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
