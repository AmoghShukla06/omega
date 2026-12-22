/**
 * C1: `WorkflowRunApprovalDecision.reason` is optional. A reject with a non-blank `response` needs no reason
 * (assertWorkflowDecisionReason accepts it), so the type takes such a decision without a cast. The lineage metadata
 * writes `reason` only when the decision carries one: an approve or a reject with a reason keeps its bytes.
 *
 * RED at 8a7768a55: the probe below fails to type-check there (`reason` is a required string).
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { continueWorkflowRunRecord, type WorkflowRunApprovalDecision } from "./workflow-run-lineage.js";
import { workflowRunRecord } from "./workflow-runs.js";
import type { AgentWorkflow, AgentWorkflowRunOutput } from "./workflow.js";

const CORE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PROBE = path.join(CORE_DIR, "src", "__ome842_reason_probe__.ts");
const PROBE_SOURCE = `import type { WorkflowRunApprovalDecision } from "./workflow-run-lineage.js";
export const responded: WorkflowRunApprovalDecision = { approvalId: "release", approved: false, response: "Bump the minor." };
export const approved: WorkflowRunApprovalDecision = { approvalId: "release", approved: true };
export const rejected: WorkflowRunApprovalDecision = { approvalId: "release", approved: false, reason: "Tests fail." };
`;

/** Type errors in the probe, compiled with the package's own tsconfig against the real source. */
function probeDiagnostics(): string[] {
  const configPath = path.join(CORE_DIR, "tsconfig.json");
  const config = ts.readConfigFile(configPath, (file) => ts.sys.readFile(file));
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, CORE_DIR);
  const options: ts.CompilerOptions = { ...parsed.options, noEmit: true, declaration: false, declarationMap: false, sourceMap: false };
  const host = ts.createCompilerHost(options, true);
  const getSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (requested, languageVersion, onError, shouldCreate) => path.resolve(requested) === PROBE
    ? ts.createSourceFile(requested, PROBE_SOURCE, languageVersion, true, ts.ScriptKind.TS)
    : getSourceFile(requested, languageVersion, onError, shouldCreate);
  const fileExists = host.fileExists.bind(host);
  host.fileExists = (requested) => path.resolve(requested) === PROBE || fileExists(requested);
  const program = ts.createProgram({ rootNames: [PROBE], options, host });
  const probe = program.getSourceFile(PROBE);
  if (probe === undefined) throw new Error("the probe was not compiled");
  return [...program.getSyntacticDiagnostics(probe), ...program.getSemanticDiagnostics(probe)]
    .map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
}

const workflow: AgentWorkflow = {
  id: "release",
  name: "Release",
  entryNodeIds: ["gate"],
  outputNodeId: "gate",
  nodes: [{ id: "gate", kind: "approval", label: "Release gate", config: { approvalId: "release", required: false } }],
  edges: []
};

function run(id: string, status: string): AgentWorkflowRunOutput {
  return {
    id, workflowId: workflow.id, traceId: `trace_${id}`, status, supersteps: 1,
    startedAt: "2026-11-01T00:00:00.000Z", endedAt: "2026-11-01T00:00:01.000Z", output: null, steps: [], checkpoints: []
  } as unknown as AgentWorkflowRunOutput;
}

function continued(approval: WorkflowRunApprovalDecision) {
  const record = workflowRunRecord({ workflow, input: { input: "rc-1" }, run: run("run_original", "waiting") });
  return continueWorkflowRunRecord({
    record, workflow, input: { input: "rc-1" }, run: run("run_resumed", "succeeded"), checkpointId: "cp_waiting",
    source: "test", approval, continuedAt: "2026-11-01T00:00:02.000Z"
  });
}

describe("WorkflowRunApprovalDecision.reason is optional", () => {
  it("type-checks a reject that carries a response and no reason (RED at 8a7768a55)", () => {
    expect(probeDiagnostics()).toEqual([]);
  }, 120_000);

  it("writes reason into the lineage metadata only when the decision carries one", () => {
    const responded = continued({ approvalId: "release", approved: false, response: "Bump the minor." }).metadata ?? {};
    expect(Object.hasOwn(responded, "reason")).toBe(false);
    expect(responded).toMatchObject({ approvalId: "release", approved: false });
    expect(JSON.stringify(responded)).not.toContain("Bump the minor.");
  });

  it("keeps an approve and a reject with a reason byte-identical (regression)", () => {
    const approve = continued({ approvalId: "release", approved: true, reason: "Approved.", approvedBy: "ana" }).metadata ?? {};
    const reject = continued({ approvalId: "release", approved: false, reason: "Tests fail." }).metadata ?? {};
    const decisionKeys = (metadata: object) => Object.keys(metadata).filter((key) => ["approvalId", "approved", "reason", "approvedBy"].includes(key));
    expect(decisionKeys(approve)).toEqual(["approvalId", "approved", "reason", "approvedBy"]);
    expect(approve).toMatchObject({ approvalId: "release", approved: true, reason: "Approved.", approvedBy: "ana" });
    expect(decisionKeys(reject)).toEqual(["approvalId", "approved", "reason"]);
    expect(reject).toMatchObject({ approvalId: "release", approved: false, reason: "Tests fail." });
  });
});
