import { describe, expect, it } from "vitest";
import {
  createAgentOrchestrationPlan,
  createAgentOrchestrationProgressEvents,
  createAgentOrchestrationReceipt,
  createAgentOrchestrationTrace
} from "./agent-orchestration.js";

describe("Orchestration quorum_gate and operator_gate enforcement", () => {
  it("enforces quorum_gate by counting distinct non-owner reviewer approvals", () => {
    const plan = createAgentOrchestrationPlan({
      objective: "Ship quorum-verified change",
      mergeStrategy: "quorum_gate",
      learningLoop: { mode: "off" },
      participants: [
        { endpoint: { id: "worker-1", kind: "agent", agentId: "worker-1" }, role: "owner", required: true },
        { endpoint: { id: "rev-1", kind: "agent", agentId: "rev-1" }, role: "reviewer", required: true },
        { endpoint: { id: "rev-2", kind: "agent", agentId: "rev-2" }, role: "reviewer", required: true },
        { endpoint: { id: "rev-3", kind: "agent", agentId: "rev-3" }, role: "reviewer", required: true }
      ],
      workItems: [
        {
          id: "wi-1",
          title: "Implement feature",
          objective: "Implement feature with quorum",
          ownerId: "worker-1"
        }
      ]
    });

    const baseTrace = createAgentOrchestrationTrace(plan);

    // 1 vote only -> blocked by quorum_not_met (needs 2 of 3)
    const singleVote = createAgentOrchestrationProgressEvents({
      plan,
      workItemId: "wi-1",
      status: "merged",
      reviewedByIds: ["rev-1"]
    });
    const receiptSingle = createAgentOrchestrationReceipt({
      plan,
      trace: { ...baseTrace, events: [...baseTrace.events, ...singleVote] }
    });
    expect(receiptSingle.status).toBe("blocked");
    expect(receiptSingle.issues.some((i) => i.code === "quorum_not_met")).toBe(true);
    expect(receiptSingle.gates.find((g) => g.phase === "review")?.status).toBe("blocked");
    expect(receiptSingle.gates.find((g) => g.phase === "integrate")?.status).toBe("blocked");

    // Owner self-approval + 1 reviewer -> still only 1 non-owner vote, blocked!
    const selfVote = createAgentOrchestrationProgressEvents({
      plan,
      workItemId: "wi-1",
      status: "merged",
      reviewedByIds: ["worker-1", "rev-1"]
    });
    const receiptSelf = createAgentOrchestrationReceipt({
      plan,
      trace: { ...baseTrace, events: [...baseTrace.events, ...selfVote] }
    });
    expect(receiptSelf.status).toBe("blocked");
    expect(receiptSelf.issues.some((i) => i.code === "quorum_not_met")).toBe(true);

    // Observer-role participant and non-participant ("stranger-1") votes MUST NOT count toward quorum!
    const planWithObserver = createAgentOrchestrationPlan({
      objective: "Ship quorum-verified change",
      mergeStrategy: "quorum_gate",
      quorumSize: 2,
      learningLoop: { mode: "off" },
      participants: [
        { endpoint: { id: "worker-1", kind: "agent", agentId: "worker-1" }, role: "owner", required: true },
        { endpoint: { id: "rev-1", kind: "agent", agentId: "rev-1" }, role: "reviewer", required: true },
        { endpoint: { id: "rev-2", kind: "agent", agentId: "rev-2" }, role: "reviewer", required: true },
        { endpoint: { id: "obs-1", kind: "agent", agentId: "obs-1" }, role: "observer", required: false }
      ],
      workItems: [
        { id: "wi-1", title: "Implement feature", objective: "Implement feature with quorum", ownerId: "worker-1" }
      ]
    });
    const observerBase = createAgentOrchestrationTrace(planWithObserver);
    const observerVote = createAgentOrchestrationProgressEvents({
      plan: planWithObserver,
      workItemId: "wi-1",
      status: "merged",
      reviewedByIds: ["rev-1", "obs-1"]
    });
    const receiptObserver = createAgentOrchestrationReceipt({
      plan: planWithObserver,
      trace: { ...observerBase, events: [...observerBase.events, ...observerVote] }
    });
    expect(receiptObserver.status).toBe("blocked");
    expect(receiptObserver.issues.some((i) => i.code === "quorum_not_met")).toBe(true);

    const strangerVote = createAgentOrchestrationProgressEvents({
      plan: planWithObserver,
      workItemId: "wi-1",
      status: "merged",
      reviewedByIds: ["rev-1", "stranger-1"]
    });
    const receiptStranger = createAgentOrchestrationReceipt({
      plan: planWithObserver,
      trace: { ...observerBase, events: [...observerBase.events, ...strangerVote] }
    });
    expect(receiptStranger.status).toBe("blocked");
    expect(receiptStranger.issues.some((i) => i.code === "quorum_not_met")).toBe(true);

    // 2 distinct non-owner approvals -> quorum met -> ready!
    const quorumVotes = createAgentOrchestrationProgressEvents({
      plan,
      workItemId: "wi-1",
      status: "merged",
      reviewedByIds: ["rev-1", "rev-2"]
    });
    const receiptQuorum = createAgentOrchestrationReceipt({
      plan,
      trace: { ...baseTrace, events: [...baseTrace.events, ...quorumVotes] }
    });
    expect(receiptQuorum.status).toBe("ready");
    expect(receiptQuorum.issues).toEqual([]);
    expect(receiptQuorum.gates.find((g) => g.phase === "review")?.status).toBe("passed");
    expect(receiptQuorum.gates.find((g) => g.phase === "integrate")?.status).toBe("passed");
  });

  it("enforces operator_gate by requiring explicit approval from an operator or human participant", () => {
    const plan = createAgentOrchestrationPlan({
      objective: "Ship operator-approved release",
      mergeStrategy: "operator_gate",
      learningLoop: { mode: "off" },
      participants: [
        { endpoint: { id: "op-1", kind: "human", name: "Release Operator" }, role: "operator", required: true },
        { endpoint: { id: "worker-1", kind: "agent", agentId: "worker-1" }, role: "owner", required: true },
        { endpoint: { id: "rev-1", kind: "agent", agentId: "rev-1" }, role: "reviewer", required: true }
      ],
      workItems: [
        {
          id: "wi-release",
          title: "Promote release",
          objective: "Promote release to production",
          ownerId: "worker-1"
        }
      ]
    });

    const baseTrace = createAgentOrchestrationTrace(plan);

    // Non-operator agent review alone MUST NOT satisfy operator_gate!
    const agentOnly = createAgentOrchestrationProgressEvents({
      plan,
      workItemId: "wi-release",
      status: "merged",
      reviewedById: "rev-1"
    });
    const receiptAgentOnly = createAgentOrchestrationReceipt({
      plan,
      trace: { ...baseTrace, events: [...baseTrace.events, ...agentOnly] }
    });
    expect(receiptAgentOnly.status).toBe("blocked");
    expect(receiptAgentOnly.issues.some((i) => i.code === "operator_approval_missing")).toBe(true);
    expect(receiptAgentOnly.gates.find((g) => g.phase === "review")?.status).toBe("blocked");
    expect(receiptAgentOnly.gates.find((g) => g.phase === "integrate")?.status).toBe("blocked");

    // Operator rejection blocks integration
    const rejected = createAgentOrchestrationProgressEvents({
      plan,
      workItemId: "wi-release",
      status: "merged",
      operatorApprovedById: "op-1",
      operatorDecision: "rejected"
    });
    const receiptRejected = createAgentOrchestrationReceipt({
      plan,
      trace: { ...baseTrace, events: [...baseTrace.events, ...rejected] }
    });
    expect(receiptRejected.status).toBe("blocked");
    expect(receiptRejected.issues.some((i) => i.code === "operator_approval_missing")).toBe(true);

    // Explicit operator approval satisfies operator_gate -> ready!
    const approved = createAgentOrchestrationProgressEvents({
      plan,
      workItemId: "wi-release",
      status: "merged",
      operatorApprovedById: "op-1",
      operatorDecision: "approved"
    });
    const receiptApproved = createAgentOrchestrationReceipt({
      plan,
      trace: { ...baseTrace, events: [...baseTrace.events, ...approved] }
    });
    expect(receiptApproved.status).toBe("ready");
    expect(receiptApproved.issues).toEqual([]);
    expect(receiptApproved.gates.find((g) => g.phase === "review")?.status).toBe("passed");
    expect(receiptApproved.gates.find((g) => g.phase === "integrate")?.status).toBe("passed");
  });
});
