import { expect, it } from "vitest";
import { AgentWorkflowRunner, type AgentWorkflow } from "./workflow.js";
import { createOmega } from "./framework.js";
import { workflowApprovalRequest, workflowRunApprovalRequests, workflowRunRecord } from "./workflow-runs.js";

// r6 (verifier B): a selector shaped like a bound approval id that matches no pending request is refused; it is
// not read again as a legacy alias, even when a step's configured approval name is that same string.
it("refuses an unmatched bound-id selector instead of reading it as an alias", async () => {
  const foreign = "approval:v1:" + "0".repeat(64);
  const workflow: AgentWorkflow = {
    id: "exact-miss", name: "Exact miss",
    nodes: [{ id: "review", kind: "approval", config: { approvalId: foreign } }],
    edges: []
  };
  const { runtime } = createOmega({});
  const run = await new AgentWorkflowRunner({ runtime }).run(workflow, { input: "release" });
  expect(run.status).toBe("waiting");
  const record = workflowRunRecord({ workflow, input: { input: "release" }, run });
  const pending = workflowApprovalRequest([record], record.id, foreign);
  expect(pending).toBeUndefined();
  const [gate] = workflowRunApprovalRequests(record);
  expect(gate?.id).not.toBe(foreign);
  const exact = workflowApprovalRequest([record], record.id, gate!.id);
  expect(exact?.nodeId).toBe("review");
});
