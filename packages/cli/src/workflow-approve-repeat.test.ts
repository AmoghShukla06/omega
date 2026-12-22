import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileWorkflowRunStore, type AgentWorkflow } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "./index.js";

// RC journey walk H5b (workflow CLI, 2.4 then 2.8): deciding an approval a second time printed only "Workflow approval not
// found", where the permissions CLI says "already resolved"; a repeat decision keeps its exit code and first lines (docs pin
// them) and now says the approval is no longer pending. `--reject` with no `--reason` succeeded with a default reason the
// how-to forbids; it now refuses, as served does, and records nothing.

const approvalWorkflow: AgentWorkflow = {
  id: "h5b-approval",
  name: "h5b approval",
  entryNodeIds: ["input"],
  outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "gate", kind: "approval", label: "Release sign-off", config: { approvalId: "ship", required: true } },
    { id: "final", kind: "output", config: { inputFrom: "nodes.gate" } }
  ],
  edges: [
    { id: "input-gate", source: "input", target: "gate" },
    { id: "gate-final", source: "gate", target: "final" }
  ]
};

let dir = "";
let storePath = "";
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-h5b-"));
  storePath = path.join(dir, "runs.json");
  for (const [name, variable] of [["home", "HOME"], ["omega-home", "OMEGA_HOME"], ["brain", "OMEGA_BRAIN_DIR"]] as const) {
    await mkdir(path.join(dir, name), { recursive: true });
    vi.stubEnv(variable, path.join(dir, name));
  }
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.exitCode = undefined;
  await rm(dir, { recursive: true, force: true });
});

async function cli(args: readonly string[]): Promise<{ code: number; out: string; err: string }> {
  let out = "", err = "";
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => { out += String(chunk); return true; });
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => { err += String(chunk); return true; });
  const previous = process.exitCode;
  process.exitCode = undefined;
  try {
    await main([...args]);
  } catch (error) {
    err += error instanceof Error ? error.message : String(error);
    process.exitCode = process.exitCode ?? 1;
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
  const code = typeof process.exitCode === "number" ? process.exitCode : 0;
  process.exitCode = previous;
  return { code, out, err };
}

/** Starts one run of the approval workflow and returns its id: the run the store did not hold before. */
async function waitingRun(): Promise<string> {
  const file = path.join(dir, "workflow.json");
  await writeFile(file, JSON.stringify(approvalWorkflow));
  const before = new Set((await new FileWorkflowRunStore(storePath).list().catch(() => [])).map((record) => record.id));
  await cli(["workflow", "run", file, "--input", "T-1", "--run-store", storePath]);
  const id = (await new FileWorkflowRunStore(storePath).list()).map((record) => record.id).find((candidate) => !before.has(candidate));
  expect(id).toBeDefined();
  return id!;
}

describe("omega workflow approve says what happened (RC walk H5b)", { timeout: 60_000 }, () => {
  it("a second decision keeps its first lines and exit 1, then says the approval is no longer pending and how to look", async () => {
    const id = await waitingRun();
    expect((await cli(["workflow", "approve", id, "--approval", "ship", "--reason", "ok", "--run-store", storePath])).code).toBe(0);
    const again = await cli(["workflow", "approve", id, "--approval", "ship", "--reason", "ok", "--run-store", storePath]);
    expect(again.code).toBe(1);
    const lines = again.out.split("\n");
    expect(lines[0]).toBe(`Workflow approval not found: ${id} approval=ship`);
    expect(lines[1]).toBe(`Store: ${storePath}`);
    expect(lines[2]).toBe(`No pending approval ship on this run (status succeeded): it was already decided, or the run moved on. Nothing changed. See: omega workflow get ${id} --run-store ${storePath}`);
  });

  it("--json keeps found:false and adds pending:false with the run's status when the run exists", async () => {
    const id = await waitingRun();
    await cli(["workflow", "approve", id, "--approval", "ship", "--reason", "ok", "--run-store", storePath]);
    const again = await cli(["workflow", "approve", id, "--approval", "ship", "--run-store", storePath, "--json"]);
    expect(again.code).toBe(1);
    expect(JSON.parse(again.out)).toMatchObject({ found: false, pending: false, status: "succeeded" });
  });

  it("a run that does not exist keeps today's two lines only", async () => {
    await waitingRun();
    const missing = await cli(["workflow", "approve", "workflow_run_missing", "--approval", "ship", "--run-store", storePath]);
    expect(missing.code).toBe(1);
    expect(missing.out).toBe(`Workflow approval not found: workflow_run_missing approval=ship\nStore: ${storePath}\n`);
  });

  // A rejection needs a reason on every surface (served answers 422 invalid_decision with this wording).
  it("--reject with no --reason refuses with served's wording and exit 2, and records nothing: the run still waits", async () => {
    const id = await waitingRun();
    const rejected = await cli(["workflow", "approve", id, "--reject", "--run-store", storePath]);
    expect(rejected.code).toBe(2);
    expect(rejected.err).toContain('omega workflow approve: Add a reason to reject: it is kept on the receipt and passed to the workflow. Give it with --reason "<why>". Nothing was decided.');
    expect(rejected.out).toBe("");
    const record = await new FileWorkflowRunStore(storePath).get(id);
    expect(String(record?.run.status)).toBe("waiting");
    const blank = await cli(["workflow", "approve", id, "--reject", "--reason", "   ", "--run-store", storePath]);
    expect(blank.code).toBe(2);
  });

  it("--reject with --reason decides, and an approval needs no reason", async () => {
    const first = await waitingRun();
    // The gate is required with no branch on the decision, so a rejection fails the run and approve exits 1 (core's contract).
    expect((await cli(["workflow", "approve", first, "--reject", "--reason", "Needs a migration note.", "--run-store", storePath])).code).toBe(1);
    expect(String((await new FileWorkflowRunStore(storePath).get(first))?.run.status)).toBe("refused");
    const second = await waitingRun();
    expect((await cli(["workflow", "approve", second, "--approval", "ship", "--run-store", storePath])).code).toBe(0);
  });
});
