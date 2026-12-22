import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  FRAMEWORKS_INDEX_PATH,
  MATRIX_RESULTS_PATH,
  runUpdateDeployMatrix,
} from "./update-deploy-matrix.mjs";

test("frameworks/index.md matches committed matrix-results.json under --check", () => {
  const res = runUpdateDeployMatrix(["--check"]);
  assert.equal(res.ok, true, res.message);
  const indexText = readFileSync(FRAMEWORKS_INDEX_PATH, "utf8");
  assert.ok(indexText.includes("## Runnable deploy starters"));
  for (const starterId of [
    "omega-ts",
    "langgraph-python",
    "mastra-ts",
    "crewai-python",
    "openai-agents-python",
    "adk-python",
    "claude-agent-sdk",
    "pydantic-ai",
    "autogen",
    "langgraph-js",
    "strands",
    "vercel-ai",
  ]) {
    assert.ok(indexText.includes(`\`${starterId}\``), `index.md missing starter ${starterId}`);
  }
});

test("--check fails if the Deployment-verified (live) column or starters table drifts from matrix-results.json", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "deploy-matrix-docs-"));
  try {
    const matrixCopy = path.join(dir, "matrix.json");
    const indexCopy = path.join(dir, "index.md");
    const matrix = JSON.parse(readFileSync(MATRIX_RESULTS_PATH, "utf8"));
    writeFileSync(matrixCopy, JSON.stringify(matrix));
    writeFileSync(
      indexCopy,
      [
        "# Framework adapters",
        "| Framework | Verification status | State tier | Deployment-verified (live) | Verified scope |",
        "| --- | --- | --- | --- | --- |",
        "| Google ADK | Runtime-child verified | `native` | Verified (live) | Scope |",
        "",
        "## Runnable deploy starters",
        "| Starter | Framework | Directory | Secret forwarded | Starter harness | Deployment-verified (live) |",
        "| --- | --- | --- | --- | --- | --- |",
        "| `omega-ts` | Omega TypeScript | `examples/deploy-matrix/omega-ts` | `--secret OPENAI_API_KEY` | Verified (mock HTTP provider) | Verified (live) |",
      ].join("\n"),
    );
    const drift = runUpdateDeployMatrix(["--check"], {
      matrixPath: matrixCopy,
      indexPath: indexCopy,
    });
    assert.equal(drift.ok, false);
    const sync = runUpdateDeployMatrix([], { matrixPath: matrixCopy, indexPath: indexCopy });
    assert.equal(sync.ok, true);
    const updated = readFileSync(indexCopy, "utf8");
    assert.ok(
      updated.includes("| Google ADK | Runtime-child verified | `native` | Not yet | Scope |"),
    );
    assert.ok(
      updated.includes(
        "| `omega-ts` | Omega TypeScript | `examples/deploy-matrix/omega-ts` | `--secret OPENAI_API_KEY` | Verified (mock HTTP provider) | Not yet |",
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
