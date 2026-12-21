import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PROJECT_CAPABILITIES_PROTOCOL } from "@omega/core";

const tempDirs: string[] = [];
const cliBin = path.resolve(import.meta.dirname, "../bin/omega.mjs");

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runCli(
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, [cliBin, ...args], {
      cwd,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: 0, stdout, stderr: "" };
  } catch (error) {
    const err = error as { status?: number; stdout?: string; stderr?: string };
    return {
      status: err.status ?? 1,
      stdout: String(err.stdout ?? ""),
      stderr: String(err.stderr ?? ""),
    };
  }
}

function seedProject(parentDir: string): string {
  const projectDir = path.join(parentDir, "support");
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(
    path.join(projectDir, "omega.agent.json"),
    JSON.stringify(
      {
        id: "support-agent",
        name: "Support Agent",
        instructions: "Help the customer.",
        model: "echo",
        tools: ["search_docs", "lookup_account"],
        skills: ["support-triage"],
      },
      null,
      2,
    ),
  );
  writeFileSync(
    path.join(projectDir, "omega.capabilities.json"),
    JSON.stringify(
      {
        protocol: PROJECT_CAPABILITIES_PROTOCOL,
        tools: [
          { name: "search_docs", description: "Search docs" },
          { name: "lookup_account", description: "Lookup account" },
        ],
        skills: [
          {
            name: "support-triage",
            description: "Triage support tickets",
            instructions: "Classify urgency.",
          },
        ],
      },
      null,
      2,
    ),
  );
  return projectDir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("omega worker project capability resolution from parent directory", () => {
  it("lists --capabilities in omega worker --help", () => {
    const home = makeTempDir("omega-worker-help-home-");
    const res = runCli(["worker", "--help"], process.cwd(), { ...process.env, OMEGA_HOME: home });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("--capabilities");
  });

  it("drains JSON and SQLite queued runs from parent directory and leaves jobs queued when declarations are missing", () => {
    const parentDir = makeTempDir("omega-worker-parent-");
    const home = makeTempDir("omega-worker-home-");
    const env: NodeJS.ProcessEnv = { ...process.env, OMEGA_HOME: home };
    const projectDir = seedProject(parentDir);

    // 1. JSON run store queued from parent dir
    const queueJson = runCli(
      [
        "run",
        "--spec",
        "support/omega.agent.json",
        "--input",
        "job from parent json",
        "--durable",
        "--queued",
        "--run-store",
        "support/.omega/runs.json",
      ],
      parentDir,
      env,
    );
    expect(queueJson.status).toBe(0);
    expect(queueJson.stdout).toContain("--capabilities");

    const drainJson = runCli(
      [
        "worker",
        "--run-store",
        "support/.omega/runs.json",
        "--provider",
        "echo",
        "--max-runs",
        "1",
      ],
      parentDir,
      env,
    );
    expect(drainJson.status).toBe(0);
    const listJson = runCli(
      ["runs", "list", "--run-store", "support/.omega/runs.json", "--json"],
      parentDir,
      env,
    );
    expect(listJson.status).toBe(0);
    const jsonRuns = JSON.parse(listJson.stdout) as
      | {
          runs?: Array<{ status: string }>;
        }
      | Array<{ status: string }>;
    const jsonRows = Array.isArray(jsonRuns) ? jsonRuns : (jsonRuns.runs ?? []);
    expect(jsonRows[0]?.status).toBe("succeeded");

    // 2. SQLite run store queued from parent dir
    const queueSqlite = runCli(
      [
        "run",
        "--spec",
        "support/omega.agent.json",
        "--input",
        "job from parent sqlite",
        "--durable",
        "--queued",
        "--run-store",
        "support/.omega/pair.sqlite",
      ],
      parentDir,
      env,
    );
    expect(queueSqlite.status).toBe(0);

    const drainSqlite = runCli(
      [
        "worker",
        "--run-store",
        "support/.omega/pair.sqlite",
        "--provider",
        "echo",
        "--max-runs",
        "1",
      ],
      parentDir,
      env,
    );
    expect(drainSqlite.status).toBe(0);

    // 3. Missing declarations: remove omega.capabilities.json, queue a run manually via store, verify worker exits nonzero and leaves run QUEUED (not failed!)
    const queueMissing = runCli(
      [
        "run",
        "--spec",
        "support/omega.agent.json",
        "--input",
        "job missing caps",
        "--durable",
        "--queued",
        "--run-store",
        "support/.omega/missing.json",
      ],
      parentDir,
      env,
    );
    expect(queueMissing.status).toBe(0);
    unlinkSync(path.join(projectDir, "omega.capabilities.json"));
    expect(existsSync(path.join(projectDir, "omega.capabilities.json"))).toBe(false);

    const drainMissing = runCli(
      [
        "worker",
        "--run-store",
        "support/.omega/missing.json",
        "--provider",
        "echo",
        "--max-runs",
        "1",
      ],
      parentDir,
      env,
    );
    expect(drainMissing.status).toBe(2);
    expect(drainMissing.stderr).toContain("--capabilities");
    expect(drainMissing.stderr).toContain("search_docs");

    const listMissing = runCli(
      ["runs", "list", "--run-store", "support/.omega/missing.json", "--json"],
      parentDir,
      env,
    );
    expect(listMissing.status).toBe(0);
    const stillQueued = JSON.parse(listMissing.stdout) as
      | {
          runs?: Array<{ status: string }>;
        }
      | Array<{ status: string }>;
    const missingRows = Array.isArray(stillQueued) ? stillQueued : (stillQueued.runs ?? []);
    expect(missingRows[0]?.status).toBe("queued");
  }, 60_000);

  it("keeps draining the queue when the first queued run is missing declarations", () => {
    const parentDir = makeTempDir("omega-worker-mixed-");
    const home = makeTempDir("omega-worker-mixed-home-");
    const env: NodeJS.ProcessEnv = { ...process.env, OMEGA_HOME: home };
    const projectDir = seedProject(parentDir);
    const plainDir = path.join(parentDir, "plain");
    mkdirSync(plainDir, { recursive: true });
    writeFileSync(
      path.join(plainDir, "omega.agent.json"),
      JSON.stringify(
        { id: "plain-agent", name: "Plain Agent", instructions: "Answer briefly.", model: "echo" },
        null,
        2,
      ),
    );
    const store = "support/.omega/mixed.json";

    const queueBad = runCli(
      [
        "run",
        "--spec",
        "support/omega.agent.json",
        "--input",
        "needs caps",
        "--durable",
        "--queued",
        "--run-store",
        store,
      ],
      parentDir,
      env,
    );
    expect(queueBad.status).toBe(0);
    unlinkSync(path.join(projectDir, "omega.capabilities.json"));
    const queueGood = runCli(
      [
        "run",
        "--spec",
        "plain/omega.agent.json",
        "--input",
        "no tools needed",
        "--durable",
        "--queued",
        "--run-store",
        store,
      ],
      parentDir,
      env,
    );
    expect(queueGood.status).toBe(0);

    const drain = runCli(
      ["worker", "--run-store", store, "--provider", "echo", "--max-runs", "2"],
      parentDir,
      env,
    );
    expect(drain.stderr).toContain("draining the other queued runs");
    expect(drain.stderr).toContain("search_docs");

    const list = runCli(["runs", "list", "--run-store", store, "--json"], parentDir, env);
    expect(list.status).toBe(0);
    const parsed = JSON.parse(list.stdout) as
      | { runs?: Array<{ status: string; agent?: { id?: string } }> }
      | Array<{ status: string; agent?: { id?: string } }>;
    const rows = Array.isArray(parsed) ? parsed : (parsed.runs ?? []);
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.status !== "queued")).toBe(true);
    expect(rows.some((row) => row.status === "succeeded")).toBe(true);
  }, 60_000);
});
