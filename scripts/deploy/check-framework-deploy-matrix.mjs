#!/usr/bin/env node
/**
 * Per-framework `--local-docker` live deployment verification matrix runner
 * and starter harness entrypoint.
 *
 * For each framework configured with a `starterDir` or `initTemplate`, runs
 * `omega deploy --local-docker` forwarding declared `--secret <NAME>` flags,
 * sends a `/studio/v1/runs` request checking `modelCalls >= 1`, tears down the
 * local deployment, and writes structured results JSON consumed by
 * `scripts/docs/update-deploy-matrix.mjs`.
 *
 * Fails non-zero unless `--dry-run` is passed, `--starter-harness` passes for
 * all selected starters, or every selected framework completes live deployment
 * verification with `modelCalls >= 1`.
 */

import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { extractModelCalls, runStarterHarnessCli } from "./starter-harness.mjs";

const execFileAsync = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, "..", "..");
export const DEFAULT_MATRIX_PATH = path.join(
  REPO_ROOT,
  "docs",
  "public-docs",
  "deploy",
  "frameworks",
  "matrix-results.json",
);
export const CLI_DIST_ENTRY = path.join(REPO_ROOT, "packages", "cli", "dist", "index.js");

export function loadMatrixSpec(matrixPath = DEFAULT_MATRIX_PATH) {
  return JSON.parse(readFileSync(matrixPath, "utf8"));
}

export function buildDeploySecretArgs(fw, env = process.env) {
  const args = [];
  const requiredSecrets = Array.isArray(fw.requiredSecrets) ? fw.requiredSecrets : [];
  const secretSet = new Set();
  for (const name of requiredSecrets) {
    if (typeof name === "string" && name.trim().length > 0) {
      const trimmed = name.trim();
      args.push("--secret", trimmed);
      secretSet.add(trimmed);
    }
  }
  if (secretSet.size === 0 || secretSet.has("OPENAI_API_KEY")) {
    if (typeof env.OPENAI_BASE_URL === "string" && env.OPENAI_BASE_URL.trim().length > 0) {
      args.push("--env", `OPENAI_BASE_URL=${env.OPENAI_BASE_URL.trim()}`);
    }
    if (typeof env.OPENAI_MODEL === "string" && env.OPENAI_MODEL.trim().length > 0) {
      args.push("--env", `OPENAI_MODEL=${env.OPENAI_MODEL.trim()}`);
    }
  }
  if (secretSet.has("ANTHROPIC_API_KEY")) {
    if (typeof env.ANTHROPIC_BASE_URL === "string" && env.ANTHROPIC_BASE_URL.trim().length > 0) {
      args.push("--env", `ANTHROPIC_BASE_URL=${env.ANTHROPIC_BASE_URL.trim()}`);
    }
    if (typeof env.ANTHROPIC_MODEL === "string" && env.ANTHROPIC_MODEL.trim().length > 0) {
      args.push("--env", `ANTHROPIC_MODEL=${env.ANTHROPIC_MODEL.trim()}`);
    }
  }
  return args;
}

export function buildDryRunPlan(spec, selectedIds = undefined) {
  const entries = (spec.frameworks ?? []).filter(
    (fw) => !selectedIds || selectedIds.includes(fw.id),
  );
  return entries.map((fw) => {
    const secretFlags = (fw.requiredSecrets ?? []).map((s) => `--secret ${s}`).join(" ");
    const deployCmd = secretFlags
      ? `omega deploy --local-docker ${secretFlags} --json`
      : "omega deploy --local-docker --json";
    return {
      id: fw.id,
      name: fw.name,
      initTemplate: fw.initTemplate ?? null,
      starterDir: fw.starterDir ?? null,
      requiredSecrets: fw.requiredSecrets ?? [],
      starterVerified: Boolean(fw.starterVerified),
      starterStatus: fw.starterStatus ?? "Not yet",
      liveVerified: false,
      liveStatus: fw.liveStatus ?? "Not yet",
      modelCalls: 0,
      steps: [
        fw.starterDir
          ? `starter:${fw.starterDir}`
          : fw.initTemplate
            ? `omega init --template ${fw.initTemplate}`
            : `fixture:${fw.id}`,
        deployCmd,
        "POST /studio/v1/runs (assert modelCalls >= 1)",
        "omega deploy teardown --local-docker --yes",
      ],
      reason: fw.reason ?? "dry-run only; live Docker deployment check not executed",
    };
  });
}

async function runOmegaCli(args, cwd, env = process.env) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_DIST_ENTRY, ...args], {
      cwd,
      env: { ...env, CI: "true" },
      maxBuffer: 32 * 1024 * 1024,
      timeout: 300_000,
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return {
      code: typeof error?.code === "number" ? error.code : 1,
      stdout: error?.stdout ?? "",
      stderr: error?.stderr ?? String(error),
    };
  }
}

export async function runLiveFrameworkCheck(
  fw,
  { fetchImpl = fetch, env = process.env, cliRunner = runOmegaCli } = {},
) {
  if (!existsSync(CLI_DIST_ENTRY)) {
    return {
      id: fw.id,
      name: fw.name,
      initTemplate: fw.initTemplate ?? null,
      starterDir: fw.starterDir ?? null,
      liveVerified: false,
      liveStatus: "Failed",
      modelCalls: 0,
      reason: `Built CLI missing at ${CLI_DIST_ENTRY}; run pnpm build first.`,
    };
  }

  const starterPath = fw.starterDir ? path.resolve(REPO_ROOT, fw.starterDir) : null;
  if (!starterPath && !fw.initTemplate) {
    return {
      id: fw.id,
      name: fw.name,
      initTemplate: null,
      starterDir: null,
      liveVerified: false,
      liveStatus: "Not yet",
      modelCalls: 0,
      reason:
        fw.reason ??
        `No runnable starterDir or omega init --template fixture registered for ${fw.id}.`,
    };
  }

  const requiredSecrets = Array.isArray(fw.requiredSecrets) ? fw.requiredSecrets : [];
  for (const secretName of requiredSecrets) {
    const value = env[secretName];
    if (typeof value !== "string" || value.trim().length === 0) {
      return {
        id: fw.id,
        name: fw.name,
        initTemplate: fw.initTemplate ?? null,
        starterDir: fw.starterDir ?? null,
        liveVerified: false,
        liveStatus: "Not yet",
        modelCalls: 0,
        reason: `Required secret ${secretName} is not set in environment; refusing unverified live run.`,
      };
    }
  }

  const createdTempDir = !starterPath;
  const workDir = starterPath ?? mkdtempSync(path.join(tmpdir(), `omega-deploy-matrix-${fw.id}-`));
  const prefix = `mx${fw.id
    .replace(/[^a-z0-9]/giu, "")
    .slice(0, 8)
    .toLowerCase()}`;
  try {
    if (!starterPath) {
      const initRes = await cliRunner(
        ["init", "--template", fw.initTemplate, workDir, "--json"],
        workDir,
        env,
      );
      if (initRes.code !== 0) {
        return {
          id: fw.id,
          name: fw.name,
          initTemplate: fw.initTemplate,
          starterDir: null,
          liveVerified: false,
          liveStatus: "Failed",
          modelCalls: 0,
          reason: `omega init --template ${fw.initTemplate} exited ${initRes.code}: ${(initRes.stderr || initRes.stdout).trim().slice(0, 240)}`,
        };
      }
    }

    const secretArgs = buildDeploySecretArgs(fw, env);
    const deployRes = await cliRunner(
      [
        "deploy",
        "--local-docker",
        "--project",
        workDir,
        "--prefix",
        prefix,
        "--timeout",
        "300",
        ...secretArgs,
        "--json",
      ],
      workDir,
      env,
    );
    if (deployRes.code !== 0) {
      return {
        id: fw.id,
        name: fw.name,
        initTemplate: fw.initTemplate ?? null,
        starterDir: fw.starterDir ?? null,
        liveVerified: false,
        liveStatus: "Failed",
        modelCalls: 0,
        reason: `omega deploy --local-docker exited ${deployRes.code}: ${(deployRes.stderr || deployRes.stdout).trim().slice(0, 240)}`,
      };
    }

    const deployed = JSON.parse(deployRes.stdout);
    const token = readFileSync(deployed.tokenFile, "utf8").trim();
    const runRes = await fetchImpl(`${deployed.url}/studio/v1/runs`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        entry: "agent",
        input: { messages: [{ role: "user", content: "Reply with OK." }] },
      }),
    });
    const runBody = await runRes.json().catch(() => ({}));
    const modelCalls = extractModelCalls(runBody);
    const passed = runRes.ok && Number.isFinite(modelCalls) && modelCalls >= 1;
    return {
      id: fw.id,
      name: fw.name,
      initTemplate: fw.initTemplate ?? null,
      starterDir: fw.starterDir ?? null,
      liveVerified: passed,
      liveStatus: passed ? "Verified (live)" : "Failed",
      modelCalls: Number.isFinite(modelCalls) ? modelCalls : 0,
      reason: passed
        ? `Live --local-docker run succeeded on /studio/v1/runs with modelCalls=${modelCalls}.`
        : `/studio/v1/runs returned HTTP ${runRes.status} with modelCalls=${modelCalls} (< 1).`,
    };
  } finally {
    await cliRunner(
      ["deploy", "teardown", "--local-docker", "--project", workDir, "--prefix", prefix, "--yes"],
      workDir,
      env,
    ).catch(() => undefined);
    if (createdTempDir) {
      rmSync(workDir, { recursive: true, force: true });
    }
  }
}

export async function runMatrixCli(
  argv = process.argv.slice(2),
  io = { stdout: (s) => process.stdout.write(s), stderr: (s) => process.stderr.write(s) },
) {
  if (argv.includes("--starter-harness") || argv.includes("--mock")) {
    return runStarterHarnessCli(
      argv.filter((arg) => arg !== "--starter-harness" && arg !== "--mock"),
      io,
    );
  }
  const dryRun = argv.includes("--dry-run");
  const json = argv.includes("--json");
  const matrixIdx = argv.indexOf("--matrix");
  const matrixPath =
    matrixIdx !== -1 && argv[matrixIdx + 1]
      ? path.resolve(argv[matrixIdx + 1])
      : DEFAULT_MATRIX_PATH;
  const outIdx = argv.indexOf("--out");
  const outPath = outIdx !== -1 && argv[outIdx + 1] ? path.resolve(argv[outIdx + 1]) : undefined;
  const fwIdx = argv.indexOf("--framework");
  const selectedIds =
    fwIdx !== -1 && argv[fwIdx + 1]
      ? argv[fwIdx + 1]
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;

  const spec = loadMatrixSpec(matrixPath);
  const targets = (spec.frameworks ?? []).filter(
    (fw) => !selectedIds || selectedIds.includes(fw.id),
  );
  if (targets.length === 0) {
    io.stderr("deploy-matrix: no matching frameworks selected.\n");
    return 2;
  }

  let results;
  if (dryRun) {
    results = buildDryRunPlan(spec, selectedIds);
  } else {
    results = [];
    for (const fw of targets) {
      results.push(await runLiveFrameworkCheck(fw));
    }
  }

  const payload = {
    schemaVersion: 1,
    updatedAt: new Date().toISOString(),
    dryRun,
    liveRunCriteria: spec.liveRunCriteria,
    frameworks: results,
  };

  if (outPath) {
    mkdirSync(path.dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  }

  if (json) {
    io.stdout(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    for (const row of results) {
      io.stdout(`${row.id.padEnd(20)} | ${String(row.liveStatus).padEnd(16)} | ${row.reason}\n`);
    }
  }

  if (dryRun) return 0;
  return results.every((r) => r.liveVerified === true) ? 0 : 1;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runMatrixCli().then((code) => {
    process.exitCode = code;
  });
}
