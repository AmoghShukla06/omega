// A multi-turn task under a team profile: a caller that runs one task per user turn passes the turns so far as
// `history`, and the society's planner and the member runs that answer the user see them, as a single run does.
//   - flat society: the planner's request (core's society planner) and the members' requests carry the earlier turns,
//     before the new goal;
//   - verified society: the decomposer's request and the tree nodes' requests carry them, before the new goal;
//   - a task with no history sends no extra user message under either profile.
// Core's real society engine and verified task tree run; only the model is scripted, and it records every request.

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { Message, ModelRequest } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { createHarnessAgent } from "./create-harness-agent.js";
import { leanProfile, societyProfile, type HarnessProfile, type SocietyConfig } from "./profiles.js";

// The society planner's system prompt (core's society-goal-planner.ts), which runSociety plans with.
const SOCIETY_PLANNER = "You are the planner for a society of agents";
// The verified society's decomposer (verified-society.ts).
const DECOMPOSER_ID = "harness-verified-decomposer";

const TURN_1 = "My order number is ORDER-4471.";
const REPLY_1 = "Noted: ORDER-4471.";
const TURN_2 = "What is my order number?";
const REPLY_2 = "Your order number is ORDER-4471.";
const TURN_3 = "Read my order number back to me in words.";

const LOOKUP = "Find the order number the user gave earlier";
const ANSWER = "Answer the user with that order number";

const textOf = (message: Message): string => typeof message.content === "string" ? message.content : JSON.stringify(message.content);

/** A team model that records every request: the planner gets a two-part plan, the decomposer two sub-goals, anything else answers. */
function recordingTeamModel() {
  const requests: ModelRequest[] = [];
  const plan = JSON.stringify({
    mode: "society",
    rationale: "look the order number up, then answer",
    subtasks: [
      { id: "lookup", objective: LOOKUP, role: "research", owner: "harness:researcher", dependsOn: [], successCriterion: "order number found" },
      { id: "answer", objective: ANSWER, role: "implement", owner: "harness:implementer", dependsOn: ["lookup"], successCriterion: "user answered" }
    ]
  });
  const provider = functionModel({
    id: "society-history",
    respond: (request: ModelRequest) => {
      requests.push(request);
      if (request.messages.map(textOf).join("\n").includes(SOCIETY_PLANNER)) return plan;
      if (request.agent.id === DECOMPOSER_ID) return `- ${LOOKUP}\n- ${ANSWER}`;
      return REPLY_2;
    }
  });
  return { provider, requests };
}

const isPlanner = (request: ModelRequest): boolean =>
  request.agent.id === DECOMPOSER_ID || request.messages.map(textOf).join("\n").includes(SOCIETY_PLANNER);

/** A member run's request: a harness run of a team member (it is offered tools), not the planner. */
const isMember = (request: ModelRequest): boolean => !isPlanner(request) && (request.tools ?? []).length > 0;

/** The index of the first message holding `text`, or -1. */
const indexOf = (request: ModelRequest, text: string): number => request.messages.findIndex((message) => textOf(message).includes(text));

/** The index of this request's own goal: its last user message. */
const goalIndex = (request: ModelRequest): number => request.messages.map((message) => message.role).lastIndexOf("user");

/** True when each of `earlier` is in the request, in order, before the request's own goal. */
function carriesBeforeGoal(request: ModelRequest, earlier: readonly string[]): boolean {
  const goal = goalIndex(request);
  const at = earlier.map((text) => indexOf(request, text));
  return at.every((index, n) => index >= 0 && index < goal && (n === 0 || index > at[n - 1]!));
}

const flat = (society: SocietyConfig = {}): HarnessProfile =>
  societyProfile({ organs: leanProfile().organs, webSearch: false, society: { askMember: false, ...society } });
const verified = (): HarnessProfile => flat({ mode: "verified", verifiedMaxDepth: 1 });

const SCRATCH_BASE = fileURLToPath(new URL("../../../../.omega/tmp/", import.meta.url));
const roots: string[] = [];
function scratch(): string {
  mkdirSync(SCRATCH_BASE, { recursive: true });
  const root = mkdtempSync(join(SCRATCH_BASE, "harness-society-history-"));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const TURN_2_HISTORY: Message[] = [{ role: "user", content: TURN_1 }, { role: "assistant", content: REPLY_1 }];
const TURN_3_HISTORY: Message[] = [...TURN_2_HISTORY, { role: "user", content: TURN_2 }, { role: "assistant", content: REPLY_2 }];

describe.each([
  ["society", flat],
  ["verified-society", verified]
] as const)("task history under the %s profile", (_name, profile) => {
  async function run(goal: string, history: readonly Message[] | undefined) {
    const { provider, requests } = recordingTeamModel();
    const agent = createHarnessAgent({ profile: profile(), provider, workdirRoot: scratch(), sandboxKind: "local" });
    await agent.runTask({ taskId: "turn", sessionId: "conversation-1", goal, ...(history !== undefined ? { history } : {}) });
    return { planner: requests.filter(isPlanner), members: requests.filter(isMember) };
  }

  it("turn 2 sends turn 1 to the planner and to a member run, before the new goal", async () => {
    const { planner, members } = await run(TURN_2, TURN_2_HISTORY);
    expect(planner.length).toBeGreaterThan(0);
    expect(members.length).toBeGreaterThan(0);
    expect(carriesBeforeGoal(planner[0]!, [TURN_1, REPLY_1])).toBe(true);
    // The planner's own goal text follows the earlier turns.
    expect(indexOf(planner[0]!, TURN_2)).toBeGreaterThan(indexOf(planner[0]!, REPLY_1));
    expect(members.some((request) => carriesBeforeGoal(request, [TURN_1, REPLY_1]))).toBe(true);
  });

  it("turn 3's planner request carries turns 1 and 2, oldest first", async () => {
    const { planner, members } = await run(TURN_3, TURN_3_HISTORY);
    expect(planner.length).toBeGreaterThan(0);
    expect(carriesBeforeGoal(planner[0]!, [TURN_1, REPLY_1, TURN_2, REPLY_2])).toBe(true);
    expect(members.some((request) => carriesBeforeGoal(request, [TURN_1, REPLY_1, TURN_2, REPLY_2]))).toBe(true);
  });

  it("with no history, the planner and the members get one user message each", async () => {
    const { planner, members } = await run(TURN_2, undefined);
    expect(planner.length).toBeGreaterThan(0);
    expect(members.length).toBeGreaterThan(0);
    for (const request of [...planner, ...members]) {
      expect(request.messages.filter((message) => message.role === "user")).toHaveLength(1);
      expect(request.messages.map(textOf).join("\n")).not.toContain(TURN_1);
    }
  });
});
