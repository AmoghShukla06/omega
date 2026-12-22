import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  AgentWorkflowRunner,
  EchoModelProvider,
  FileWorkflowRunStore,
  OmegaRuntime,
  ProviderRegistry,
  workflowRunApprovalRequests,
  type AgentWorkflow,
  type JsonObject
} from "@omega/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { main } from "./index.js";

function approvalWorkflow(config: JsonObject = {}): AgentWorkflow {
  return {
    id: "release-review",
    name: "Release review",
    entryNodeIds: ["input"],
    outputNodeId: "final",
    nodes: [
      { id: "input", kind: "input" },
      { id: "review", kind: "approval", config: { approvalId: "ship", required: true, ...config } },
      { id: "final", kind: "output", config: { inputFrom: "nodes.review" } }
    ],
    edges: [
      { id: "input-review", source: "input", target: "review" },
      { id: "review-final", source: "review", target: "final" }
    ]
  };
}

function nestedWorkflow(child: AgentWorkflow): AgentWorkflow {
  const parent = approvalWorkflow();
  return {
    ...parent,
    id: "release-review-parent",
    nodes: parent.nodes.map((node) => node.id === "review"
      ? { id: node.id, kind: "workflow", config: { workflow: child as unknown as JsonObject } }
      : node)
  };
}

let dir: string;
let storePath: string;
let stderr: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-cli-approve-"));
  storePath = path.join(dir, "runs.json");
  for (const name of ["HOME", "OMEGA_HOME", "OMEGA_BRAIN_DIR"]) {
    const value = path.join(dir, name);
    await mkdir(value);
    vi.stubEnv(name, value);
  }
  stderr = "";
  vi.spyOn(process.stdout, "write").mockReturnValue(true);
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => { stderr += String(chunk); return true; });
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

async function park(workflow = approvalWorkflow()) {
  const store = new FileWorkflowRunStore(storePath);
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(new EchoModelProvider()) });
  const input = { input: "Release A" };
  const run = await new AgentWorkflowRunner({ runtime }).run(workflow, input);
  expect(run.status).toBe("waiting");
  const record = await store.save({ workflow, input, run });
  const [request] = workflowRunApprovalRequests(record);
  expect(request).toBeDefined();

  const approve = async (...flags: string[]) => {
    const previous = process.exitCode;
    const offset = stderr.length;
    process.exitCode = undefined;
    try {
      await main(["workflow", "approve", record.id, "--approval", request!.id, "--run-store", storePath, "--provider", "echo", ...flags]);
      return { code: process.exitCode ?? 0, error: stderr.slice(offset) };
    } catch (error) {
      // The bin reports a thrown command error on stderr and exits non-zero.
      return { code: 1, error: error instanceof Error ? error.message : String(error) };
    } finally {
      process.exitCode = previous;
    }
  };
  return { store, record, request: request!, approve };
}

it("does not overwrite the rejection that finishes after listing the exact pending approval", async () => {
  const { store, record, approve } = await park();
  const list = FileWorkflowRunStore.prototype.list;
  let winningBytes: string | undefined;
  const listSpy = vi.spyOn(FileWorkflowRunStore.prototype, "list").mockImplementation(async function (this: FileWorkflowRunStore, status) {
    const snapshot = await list.call(this, status);
    if (status !== undefined) return snapshot; // The store's opening expiry scan is not the approval queue read.
    listSpy.mockRestore();
    // Return the pre-decision snapshot after a competing command has finished writing its decision.
    const winner = await approve("--reject", "--reason", "Missing release notes");
    expect(winner.code).toBe(1);
    const stored = await store.get(record.id);
    expect(stored?.status).toBe("refused");
    expect(stored?.metadata).toMatchObject({ approved: false, reason: "Missing release notes" });
    winningBytes = await readFile(storePath, "utf8");
    return snapshot;
  });

  const loser = await approve();
  expect(winningBytes).toBeDefined();
  const final = await store.get(record.id);
  expect({
    ...loser,
    status: final?.status,
    approval: final?.metadata?.approved,
    winningBytesPreserved: await readFile(storePath, "utf8") === winningBytes
  }).toEqual({ code: 1, error: expect.stringMatching(/not waiting|no pending approval/i), status: "refused", approval: false, winningBytesPreserved: true });
});

it("rechecks the exact pending binding even when the claimed checkpoint id is the same", async () => {
  const { store, record, request, approve } = await park();
  const saveIf = FileWorkflowRunStore.prototype.saveIf;
  let replacementId: string | undefined;
  const saveIfSpy = vi.spyOn(FileWorkflowRunStore.prototype, "saveIf").mockImplementation(async function (this: FileWorkflowRunStore, id, build) {
    // Skip the opening expireWorkflowRunWaits scan (a no-op when nothing is due); intercept the actual claim write.
    if (build(record)?.metadata?.workflowRunClaim === undefined) {
      return saveIf.call(this, id, build);
    }
    saveIfSpy.mockRestore();
    const checkpoint = record.run.checkpoints.at(-1)!;
    const steps = checkpoint.state.steps as JsonObject[];
    const updatedCheckpoint = { ...checkpoint, state: { ...checkpoint.state, steps: steps.map((step) =>
      step.status === "waiting" ? { ...step, waiting: { ...step.waiting as JsonObject, input: "Release B" } } : step) } };
    const replacement = await store.save({
      ...record, run: { ...record.run, checkpoints: [...record.run.checkpoints.slice(0, -1), updatedCheckpoint] }
    });
    const [updated] = workflowRunApprovalRequests(replacement);
    expect(updated).toMatchObject({ checkpointId: request.checkpointId, approvalId: request.approvalId, input: "Release B" });
    expect(updated!.id).not.toBe(request.id);
    replacementId = updated!.id;
    return saveIf.call(this, id, build);
  });

  const result = await approve();
  expect(replacementId).toBeDefined();
  expect.soft(result.code).not.toBe(0);
  expect(result.error).toMatch(/no pending approval/i);
  const after = (await store.get(record.id))!;
  expect(workflowRunApprovalRequests(after).map(({ id }) => id)).toEqual([replacementId]);
  expect(after.metadata?.workflowRunClaim).toBeUndefined();
  expect(after.metadata?.approved).toBeUndefined();
  expect(after.input.metadata?.workflowApprovals).toBeUndefined();
});

it.each([
  { allowed: "reject", flags: [], scoped: false },
  { allowed: "approve", flags: ["--reject", "--reason", "Missing release notes"], scoped: false },
  { allowed: "reject", flags: [], scoped: true }
])("refuses a decision outside the $allowed-only policy (scoped: $scoped) without writing either receipt", async ({ allowed, flags, scoped }) => {
  const workflow = approvalWorkflow({ allowedDecisions: [allowed] });
  const { store, record, request, approve } = await park(scoped ? nestedWorkflow(workflow) : workflow);
  if (scoped) expect(request.approvalId).toBe("review/ship");
  const before = await readFile(storePath, "utf8");
  const saveIf = FileWorkflowRunStore.prototype.saveIf;
  let claimCalls = 0;
  vi.spyOn(FileWorkflowRunStore.prototype, "saveIf").mockImplementation(async function (this: FileWorkflowRunStore, id, build) {
    if (build(record)?.metadata?.workflowRunClaim !== undefined) claimCalls += 1;
    return saveIf.call(this, id, build);
  });

  const result = await approve(...flags);
  const after = (await store.get(record.id))!;
  expect(result.code).not.toBe(0);
  expect.soft(after.status).toBe("waiting");
  expect.soft(after.metadata?.approved).toBeUndefined();
  expect.soft(after.input.metadata?.workflowApprovals).toBeUndefined();
  expect(result.error).toContain(`allowed decisions: ${allowed}`);
  expect(claimCalls).toBe(0);
  expect(await readFile(storePath, "utf8")).toBe(before);
  expect(workflowRunApprovalRequests(after).map(({ id }) => id)).toEqual([request.id]);
});
