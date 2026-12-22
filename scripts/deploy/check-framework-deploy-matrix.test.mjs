import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  buildDeploySecretArgs,
  DEFAULT_MATRIX_PATH,
  loadMatrixSpec,
  REPO_ROOT,
  runLiveFrameworkCheck,
  runMatrixCli,
} from "./check-framework-deploy-matrix.mjs";

test("deploy-matrix spec lists every documented framework and refuses unverified live runs", async () => {
  const spec = loadMatrixSpec(DEFAULT_MATRIX_PATH);
  assert.ok(Array.isArray(spec.frameworks) && spec.frameworks.length === 12);
  assert.ok(Array.isArray(spec.starters) && spec.starters.length === 12);
  for (const fw of spec.frameworks) {
    assert.equal(
      fw.liveVerified,
      false,
      `${fw.id} must remain honest liveVerified=false until live Docker proof runs`,
    );
    assert.equal(fw.liveStatus, "Not yet");
  }
  const expectedStarterFrameworks = [
    "google-adk",
    "claude-agent-sdk",
    "openai-agents",
    "crewai",
    "pydantic-ai",
    "autogen-agentchat",
    "langgraph-js",
    "langgraph",
    "strands-agents",
    "vercel-ai-sdk",
    "mastra",
  ];
  for (const id of expectedStarterFrameworks) {
    const fw = spec.frameworks.find((row) => row.id === id);
    assert.ok(fw, `missing framework ${id}`);
    assert.ok(fw.starterDir, `${id} must register starterDir`);
    assert.ok(
      Array.isArray(fw.requiredSecrets) && fw.requiredSecrets.length >= 1,
      `${id} must register requiredSecrets`,
    );
  }

  const outDir = mkdtempSync(path.join(tmpdir(), "deploy-matrix-out-"));
  const resultsPath = path.join(outDir, "results.json");
  try {
    let stdout = "";
    let stderr = "";
    const code = await runMatrixCli(["--dry-run", "--json", "--out", resultsPath], {
      stdout: (s) => {
        stdout += s;
      },
      stderr: (s) => {
        stderr += s;
      },
    });
    assert.equal(code, 0, stderr);
    const written = JSON.parse(readFileSync(resultsPath, "utf8"));
    assert.equal(written.dryRun, true);
    assert.equal(written.frameworks.length, spec.frameworks.length);
    const parsed = JSON.parse(stdout);
    const lg = parsed.frameworks.find((fw) => fw.id === "langgraph");
    assert.ok(lg);
    assert.ok(lg.steps.some((step) => step.includes("--secret OPENAI_API_KEY")));
    const claude = parsed.frameworks.find((fw) => fw.id === "claude-agent-sdk");
    assert.ok(claude);
    assert.ok(claude.steps.some((step) => step.includes("--secret ANTHROPIC_API_KEY")));
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test("live mode fails closed (exit 1) when a framework has no established live deployment proof", async () => {
  const outDir = mkdtempSync(path.join(tmpdir(), "deploy-matrix-live-"));
  try {
    const code = await runMatrixCli(["--framework", "crewai", "--json"], {
      stdout: () => {},
      stderr: () => {},
    });
    assert.equal(code, 1);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test("runLiveFrameworkCheck forwards --secret flags and reads output.modelCalls from /studio/v1/runs", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "deploy-matrix-secret-"));
  const tokenFile = path.join(dir, "token.txt");
  writeFileSync(tokenFile, "test-bearer-token\n", "utf8");
  const recordedCliCalls = [];
  try {
    const secretArgs = buildDeploySecretArgs(
      { requiredSecrets: ["OPENAI_API_KEY"] },
      { OPENAI_BASE_URL: "http://127.0.0.1:9999/v1", OPENAI_MODEL: "gpt-4o-mini" },
    );
    assert.deepEqual(secretArgs, [
      "--secret",
      "OPENAI_API_KEY",
      "--env",
      "OPENAI_BASE_URL=http://127.0.0.1:9999/v1",
      "--env",
      "OPENAI_MODEL=gpt-4o-mini",
    ]);

    const anthropicSecretArgs = buildDeploySecretArgs(
      { requiredSecrets: ["ANTHROPIC_API_KEY"] },
      {
        ANTHROPIC_BASE_URL: "http://127.0.0.1:9998",
        ANTHROPIC_MODEL: "claude-haiku-4-5",
        OPENAI_BASE_URL: "http://should-not-forward",
      },
    );
    assert.deepEqual(anthropicSecretArgs, [
      "--secret",
      "ANTHROPIC_API_KEY",
      "--env",
      "ANTHROPIC_BASE_URL=http://127.0.0.1:9998",
      "--env",
      "ANTHROPIC_MODEL=claude-haiku-4-5",
    ]);

    const result = await runLiveFrameworkCheck(
      {
        id: "mastra",
        name: "Mastra",
        starterDir: "examples/deploy-matrix/mastra-ts",
        requiredSecrets: ["OPENAI_API_KEY"],
      },
      {
        env: {
          OPENAI_API_KEY: "omega-matrix-unit-test-key",
          OPENAI_BASE_URL: "http://127.0.0.1:9999/v1",
        },
        cliRunner: async (args) => {
          recordedCliCalls.push(args);
          if (args[0] === "deploy" && args[1] === "--local-docker") {
            return {
              code: 0,
              stdout: JSON.stringify({ url: "http://127.0.0.1:18123", tokenFile }),
              stderr: "",
            };
          }
          return { code: 0, stdout: "{}", stderr: "" };
        },
        fetchImpl: async (url, init) => {
          assert.equal(url, "http://127.0.0.1:18123/studio/v1/runs");
          assert.equal(init.headers.authorization, "Bearer test-bearer-token");
          const body = JSON.parse(init.body);
          assert.equal(body.entry, "agent");
          return {
            ok: true,
            status: 200,
            json: async () => ({
              id: "run-1",
              status: "succeeded",
              output: { text: "OK", modelCalls: 1 },
            }),
          };
        },
      },
    );

    assert.equal(result.liveVerified, true);
    assert.equal(result.liveStatus, "Verified (live)");
    assert.equal(result.modelCalls, 1);
    const deployCall = recordedCliCalls.find(
      (args) => args[0] === "deploy" && args[1] === "--local-docker",
    );
    assert.ok(deployCall);
    const secretIdx = deployCall.indexOf("--secret");
    assert.notEqual(secretIdx, -1);
    assert.equal(deployCall[secretIdx + 1], "OPENAI_API_KEY");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("deploy-matrix workflow forwards provider secrets to the live matrix step", () => {
  const workflow = readFileSync(
    path.join(REPO_ROOT, ".github", "workflows", "deploy-matrix.yml"),
    "utf8",
  );
  assert.match(workflow, /OPENAI_API_KEY:\s*\$\{\{\s*secrets\.OPENAI_API_KEY\s*\}\}/u);
  assert.match(workflow, /ANTHROPIC_API_KEY:\s*\$\{\{\s*secrets\.ANTHROPIC_API_KEY\s*\}\}/u);
});
