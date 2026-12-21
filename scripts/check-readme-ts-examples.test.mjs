import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PRELOAD = path.join(REPO_ROOT, "examples/docs/_shared/workspace-preload.mjs");

function extractIncludedBlock(readme, marker) {
  const idx = readme.indexOf(marker);
  assert.ok(idx >= 0, `README missing include marker: ${marker}`);
  const after = readme.slice(idx + marker.length);
  const match = after.match(/```ts\n([\s\S]*?)\n```/);
  assert.ok(match, `README missing ts fence after ${marker}`);
  return match[1];
}

test("README TypeScript examples include standalone setup, invoke main(), and print a one-line error without an API key", () => {
  const readme = readFileSync(path.join(REPO_ROOT, "README.md"), "utf8");
  assert.match(
    readme,
    /npm init -y && npm pkg set type=module && npm install @future-agi\/omega-core/,
  );

  const crewBlock = extractIncludedBlock(
    readme,
    "<!-- include: examples/docs/orchestration/crew/crew.ts#L3-L48 -->",
  );
  const durableBlock = extractIncludedBlock(
    readme,
    "<!-- include: examples/docs/orchestration/durable-runs/smallest-example.ts#L3-L55 -->",
  );
  assert.match(crewBlock, /await main\(\)/);
  assert.match(durableBlock, /await main\(\)/);

  const dir = mkdtempSync(path.join(tmpdir(), "omega-readme-ts-"));
  try {
    writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ name: "readme-smoke", type: "module" }) + "\n",
    );
    writeFileSync(path.join(dir, "crew.ts"), crewBlock + "\n");
    writeFileSync(path.join(dir, "durable.ts"), durableBlock + "\n");

    const cleanEnv = { ...process.env };
    delete cleanEnv.OPENAI_API_KEY;
    delete cleanEnv.OMEGA_MODEL;
    delete cleanEnv.OPENROUTER_API_KEY;
    delete cleanEnv.ANTHROPIC_API_KEY;

    const crewRun = spawnSync(process.execPath, ["--import", PRELOAD, "crew.ts"], {
      cwd: dir,
      env: cleanEnv,
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.notEqual(crewRun.status, 0, "crew.ts should exit non-zero without an API key");
    const crewErrLines = crewRun.stderr.trim().split("\n").filter(Boolean);
    assert.equal(crewErrLines.length, 1, `expected one-line key error, got: ${crewRun.stderr}`);
    assert.match(crewErrLines[0], /No API key for openai/i);

    const durableRun = spawnSync(process.execPath, ["--import", PRELOAD, "durable.ts"], {
      cwd: dir,
      env: cleanEnv,
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.notEqual(durableRun.status, 0, "durable.ts should exit non-zero without an API key");
    assert.match(durableRun.stdout + durableRun.stderr, /No API key for openai/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
