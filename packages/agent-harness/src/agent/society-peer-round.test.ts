// runSocietyTask against core's REAL runSociety (society.test.ts mocks it): a peer-review round runs only where the
// owner can revise its draft from the peer's reply (core's `peerReviewExecutorRevision`, society-runtime.ts). Without
// that the reply cannot change the member's artifact, so the round would only cost its wait: no peer is asked, and the
// result says why when a round was asked for. A run's composition record declares only the rounds that run.

import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { runSociety } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import type { AgentTaskInput, AgentTaskResult } from "./contract.js";
import { createHarnessAgent } from "./create-harness-agent.js";
import { leanProfile, societyProfile, type SocietyConfig } from "./profiles.js";
import { DEFAULT_SOCIETY_CANDIDATES, runSocietyTask } from "./society.js";

// The society planner's system prompt (core's society-goal-planner.ts), which runSociety plans with.
const SOCIETY_PLANNER = "You are the planner for a society of agents";
// How core's question to a peer starts (societyPeerReviewQuestion, society-peer-review.ts).
const PEER_QUESTION = "Can you validate my approach for subtask";

const PLAN = JSON.stringify({
  mode: "society",
  rationale: "split build and review",
  // At a width above 1 (the society profile's), core accepts a chain only with the planner's reason; at 1 it reads none.
  chainReason: "the review needs the parser to exist first",
  subtasks: [
    { id: "build", objective: "Implement the parser", role: "implement", dependsOn: [], successCriterion: "parser written" },
    { id: "check", objective: "Review the parser for flaws", role: "review", dependsOn: ["build"], successCriterion: "review done" }
  ]
});
const SUBTASKS = 2;
const PEER_REPLY = "PEER NOTE: handle the empty input too.";

const textOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((part) => (typeof part === "object" && part !== null && "text" in part ? String((part as { text: unknown }).text) : "")).join("")
      : "";

/** Core's model double, counting the peer-review requests: each one's input is core's question to a peer. */
function countingModel() {
  const peerRequests: string[] = [];
  const model = functionModel({
    id: "peer-round-model",
    respond: (request) => {
      if (request.messages.map((m) => textOf(m.content)).join("\n").includes(SOCIETY_PLANNER)) return PLAN;
      const users = request.messages.filter((m) => m.role === "user");
      const input = users.length === 0 ? "" : textOf(users[users.length - 1]!.content);
      if (input.startsWith(PEER_QUESTION)) {
        peerRequests.push(input);
        return PEER_REPLY;
      }
      return "ok";
    }
  });
  return { model, peerRequests };
}

function recordingRunner(goals: string[]) {
  return async (task: AgentTaskInput): Promise<AgentTaskResult> => {
    goals.push(task.goal);
    return { taskId: task.taskId, status: "completed", output: `done:${task.taskId}`, turns: 1, toolCalls: 0, toolsUsed: [], toolFailures: 0, artifacts: [], startedAtMs: 0, endedAtMs: 1 };
  };
}

describe("runSocietyTask peer-review round, with core's real runSociety", () => {
  it("the society profile with no revision executor sends no peer request", async () => {
    const { model, peerRequests } = countingModel();
    const goals: string[] = [];
    const config = societyProfile().society;
    if (config === false) throw new Error("the society profile runs a society");
    // The profile itself asks no round; it sets only how many members work at the same time.
    expect(config).toEqual({ maxConcurrentSubtasks: 3 });
    const result = await runSocietyTask({ taskId: "t-profile", goal: "Build a parser and review it" }, { runner: recordingRunner(goals), provider: model, config });
    expect(result.status).toBe("completed");
    expect(goals).toHaveLength(SUBTASKS);
    expect(peerRequests).toHaveLength(0);
  });

  it("a run with a revision executor wired still takes its round, and each owner revises with the reply", async () => {
    const { model, peerRequests } = countingModel();
    const goals: string[] = [];
    const result = await runSocietyTask(
      { taskId: "t-wired", goal: "Build a parser and review it" },
      { runner: recordingRunner(goals), provider: model, config: { maxPeerRounds: 1 }, peerReviewExecutorRevision: true }
    );
    expect(result.status).toBe("completed");
    expect(peerRequests).toHaveLength(SUBTASKS);
    // Each owner runs a second time, with its draft and the peer's reply.
    expect(goals).toHaveLength(2 * SUBTASKS);
    const revisions = goals.filter((goal) => goal.includes("YOUR DRAFT:"));
    expect(revisions).toHaveLength(SUBTASKS);
    for (const goal of revisions) expect(goal).toContain(PEER_REPLY);
    expect(result.transcriptRef).not.toHaveProperty("peerReview");
  });

  it("a caller's maxPeerRounds with no revision executor runs no round, and the result's label says why", async () => {
    const { model, peerRequests } = countingModel();
    const goals: string[] = [];
    const result = await runSocietyTask(
      { taskId: "t-explicit", goal: "Build a parser and review it" },
      { runner: recordingRunner(goals), provider: model, config: { maxPeerRounds: 2 } }
    );
    expect(result.status).toBe("completed");
    expect(goals).toHaveLength(SUBTASKS);
    expect(peerRequests).toHaveLength(0);
    expect((result.transcriptRef as { peerReview?: unknown }).peerReview).toEqual({
      type: "society-peer-review-not-run",
      reason: "noRevisionExecutor",
      maxPeerRounds: 2
    });
  });

  it("a run that asks for no round carries no not-run label", async () => {
    const noRound: readonly SocietyConfig[] = [{}, { maxPeerRounds: 0 }];
    for (const config of noRound) {
      const { model, peerRequests } = countingModel();
      const goals: string[] = [];
      const result = await runSocietyTask({ taskId: "t-no-round", goal: "Build a parser and review it" }, { runner: recordingRunner(goals), provider: model, config });
      expect(result.status).toBe("completed");
      expect(peerRequests).toHaveLength(0);
      expect(result.transcriptRef, JSON.stringify(config)).not.toHaveProperty("peerReview");
    }
  });

  it("an invalid maxPeerRounds throws core's own RangeError, with or without a revision executor", async () => {
    for (const maxPeerRounds of [-1, 1.5]) {
      const { model } = countingModel();
      const coreError: unknown = await runSociety("Build a parser and review it", DEFAULT_SOCIETY_CANDIDATES, {}, { workerProvider: model, maxPeerRounds })
        .catch((error: unknown) => error);
      expect(coreError).toBeInstanceOf(RangeError);
      for (const peerReviewExecutorRevision of [false, true]) {
        const goals: string[] = [];
        const outcome: unknown = await runSocietyTask(
          { taskId: "t-invalid", goal: "Build a parser and review it" },
          { runner: recordingRunner(goals), provider: model, config: { maxPeerRounds }, peerReviewExecutorRevision }
        ).catch((error: unknown) => error);
        expect(outcome, `maxPeerRounds ${maxPeerRounds}, revision executor ${peerReviewExecutorRevision}`).toBeInstanceOf(RangeError);
        expect((outcome as Error).message).toBe((coreError as Error).message);
        expect(goals).toHaveLength(0);
      }
    }
  });
});

describe("createHarnessAgent's composition record declares only the peer rounds that run", () => {
  // createHarnessAgent wires no revision executor, so no society run of its takes a round, whatever its profile asks.
  const memberDeclarationHashes = async (taskId: string, society: SocietyConfig) => {
    const { model, peerRequests } = countingModel();
    const result = await createHarnessAgent({ profile: leanProfile({ id: "lean-peer-declared", society }), provider: model, sandboxKind: "local" })
      .runTask({ taskId, goal: "Build a parser and review it", workdir: mkdtempSync(join(tmpdir(), "harness-peer-declared-")) });
    expect(result.status, result.error).toBe("completed");
    expect(peerRequests).toHaveLength(0);
    const members = result.societyMemberExecutionCompositionAttestations ?? [];
    expect(members).toHaveLength(SUBTASKS);
    return members.map((member) => (member.canonicality === "canonical" ? member.composition.society.declarationHash : undefined));
  };

  it("a profile's maxPeerRounds with no revision executor declares the same as a profile that asks for none", async () => {
    const asked = await memberDeclarationHashes("t-declared-asked", { maxPeerRounds: 2 });
    const none = await memberDeclarationHashes("t-declared-none", {});
    for (const hash of none) expect(typeof hash).toBe("string");
    expect(asked).toEqual(none);
  }, 60_000);
});
