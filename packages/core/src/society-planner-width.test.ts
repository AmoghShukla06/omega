/**
 * The planner knows how many members work at the same time, and the result lists the waves.
 *
 * With `maxConcurrentSubtasks` above 1 the society planner is told the width and how a team splits its work: parts
 * first, each done whole by its owner; every member can do every kind of work; each part names what it alone
 * writes; one package subtask joins and checks; an optional short interface subtask first; single mode for work
 * that cannot be split; and a chain only with the planner's one-sentence reason. At a width of 1 the planner's text
 * is the one it has always been, byte for byte. The result lists the dependency waves the plan was dispatched in.
 * A named owner wins at every width; above 1 the unnamed parts of a wave go to the free members in society order.
 *
 * Zero spend: scripted providers and fake executors only.
 */
import { describe, expect, it } from "vitest";

import { societyPlannerSystemPrompt, type SocietyPlannerMember } from "./society-goal-planner.js";
import {
  createMockDecompositionProvider,
  runSociety,
  type SocietyCandidate,
  type SocietyRuntimeOptions,
} from "./society-runtime.js";
import { createMockEmergenceProvider } from "./testing/mock-emergence.js";
import type { ModelProvider, ModelRequest } from "./types.js";

const CANDIDATES: readonly SocietyCandidate[] = [
  { id: "agent-alpha", name: "Alpha", capabilities: "research gather information explore planning" },
  { id: "agent-beta", name: "Beta", capabilities: "implement write code build execute" },
  { id: "agent-gamma", name: "Gamma", capabilities: "test verify validate critic review" },
];

const ROLES = [
  { name: "researcher", description: "research planning", required: true },
  { name: "implementer", description: "implement write code", required: true },
  { name: "critic", description: "test verify validate", required: true },
];

// The roster the planner sees for these candidates and roles (one member per role, in role order).
const RUN_MEMBERS: readonly SocietyPlannerMember[] = [
  { id: "agent-alpha", role: "researcher", roleDescription: "research planning", capabilities: "research gather information explore planning" },
  { id: "agent-beta", role: "implementer", roleDescription: "implement write code", capabilities: "implement write code build execute" },
  { id: "agent-gamma", role: "critic", roleDescription: "test verify validate", capabilities: "test verify validate critic review" },
];

const MEMBERS: readonly SocietyPlannerMember[] = [
  { id: "agent-alpha", role: "researcher", roleDescription: "research planning", capabilities: "research gather information explore planning" },
  { id: "agent-beta", role: "implementer" },
];

// Today's executor prompt for MEMBERS, byte for byte.
const TODAY_EXECUTOR_PROMPT = [
  "You are the planner for a society of agents that works on one goal together. Split the goal into subtasks",
  "these members can actually complete, and give each subtask to the member best placed to do it.",
  "",
  "WHAT THE MEMBERS CAN DO",
  "Each member works through the host's executor, which gives it the tools the host allows (it may be able to run commands or code). Plan executable work only where a member's capabilities below show it can do it.",
  "",
  "THE MEMBERS",
  "- id=agent-alpha | role: researcher (research planning) | capabilities: research gather information explore planning",
  "- id=agent-beta | role: implementer",
  "",
  "The caller has already decided this work runs as a society, so DO decompose it. Each subtask must be a",
  "MATERIALLY DIFFERENT piece of work with its own deliverable; never restate the overall goal in more than one",
  "subtask, and never tell two subtasks apart only by a number. If you truly cannot find two different pieces of",
  "work, answer {\"mode\": \"single\"}.",
  "",
  "RULES",
  "- Plan only work the members can do as described above.",
  "- \"role\" is the KIND of work, one of: explore (find and analyse what is known), implement (produce the main work product: a draft, a design, a document or code), test (check a result against its criterion), fix (correct a flawed result), package (assemble the final deliverable from the other subtasks), review (find risks, errors and gaps).",
  "- \"owner\" is the id of the member who should do the subtask, from THE MEMBERS above.",
  "- Give every subtask a concrete success criterion that the member's own written answer can meet.",
  "- Size each subtask to the goal. When the goal asks for a short answer (a few bullets, a short list, a",
  "  paragraph), each subtask's deliverable is its small piece of that answer, such as one bullet, not a guide or",
  "  a document.",
  "- Prefer the fewest distinct, substantive subtasks needed to cover the goal (typically 2-4 subtasks unless",
  "  more clearly independent deliverables are required); never spend a subtask purely on meta-planning or",
  "  restating what later subtasks will do.",
  "- Every item the goal names belongs to one subtask's objective, so none is left out of the answer.",
  "- id must be \"subtask-N\" (N from 1); dependsOn lists the ids that must finish first; list subtasks so that",
  "  dependencies come first; the first subtask(s) have an empty dependsOn; at most 6 subtasks.",
  "",
  "Respond with JSON only:",
  "{\"mode\":\"society\",\"rationale\":\"<why>\",\"subtasks\":[{\"id\":\"subtask-1\",\"objective\":\"<what to do>\",",
  "\"role\":\"<explore|implement|test|fix|package|review>\",\"owner\":\"<member id>\",\"dependsOn\":[],",
  "\"successCriterion\":\"<how to tell it is done>\"}]}",
].join("\n");

/** The prompt with each rule on one line: a continuation line ("\n  ...") joins the line before it. */
const flat = (prompt: string): string => prompt.replace(/\n  /g, " ");

/** The rules an executor society's planner gets at a width of 2, each as one line of `flat(prompt)`. */
const EXECUTOR_PARTS_RULES = [
  "- Up to 2 members work at the same time. Plan PARTS first: pieces of the deliverable that can be made without each other's output (different files, modules, sections or questions). A part never depends on another part.",
  "- Each part is done whole by its owner: it explores, makes and checks its own piece. Do not split one piece of work into explore / implement / review steps across members.",
  "- Every member can do every kind of work; a member's role is a point of view, not a limit.",
  "- Name in each part's objective the files or sections it alone writes. Two parts never write the same file.",
  "- End with ONE package subtask that depends on every part: it joins the parts, fixes the seams, and runs the task's own check.",
  "- If the parts need a shared interface first, plan one short first subtask that fixes the interface; the parts then depend only on it.",
  "- If the work is one indivisible piece, answer {\"mode\":\"single\"}.",
  "- Plan a chain (each subtask depends on the one before it) only when no two parts can be made without each other's output, and then give \"chainReason\": one sentence saying why. A chain without \"chainReason\" is not accepted.",
];

/** Where a model society's rules differ from an executor society's: no files. */
const MODEL_PARTS_RULES = [
  "- Up to 3 members work at the same time. Plan PARTS first: pieces of the deliverable that can be made without each other's output (different sections, topics or questions). A part never depends on another part.",
  "- Name in each part's objective the sections it alone writes. Two parts never write the same section.",
  "- End with ONE package subtask that depends on every part: it joins the parts, fixes the seams, and checks the whole against the goal.",
];

/** The answer format at a width above 1 also shows where a chain's reason goes. */
const CHAIN_FORMAT = "A chain adds \"chainReason\":\"<one sentence>\" after \"rationale\".";

/** The society planner's system prompt as a planner of this signature is called with it. */
type PlannerPromptWithOptions = (
  members: readonly SocietyPlannerMember[],
  memberExecution: "model" | "executor" | "placeholder",
  options: { readonly maxConcurrentSubtasks?: number },
) => string;
const promptWithOptions = societyPlannerSystemPrompt as unknown as PlannerPromptWithOptions;

const PLAN_SUBTASKS = [
  { id: "subtask-1", objective: "Write the parser module", role: "implement", dependsOn: [], successCriterion: "the parser is written" },
  { id: "subtask-2", objective: "Write the formatter module", role: "implement", dependsOn: [], successCriterion: "the formatter is written" },
  { id: "subtask-3", objective: "Review the parser and the formatter together", role: "review", dependsOn: ["subtask-1", "subtask-2"], successCriterion: "one review of both" },
];

// The planner's reply names an owner for subtask-1 only: the critic, although the lane is an implement lane.
const PLAN = {
  mode: "society",
  rationale: "two independent parts, then one that needs both",
  subtasks: PLAN_SUBTASKS.map((subtask) => (subtask.id === "subtask-1" ? { ...subtask, owner: "agent-gamma" } : subtask)),
};

/** A planner model that answers with PLAN and records the system text it was given. */
function recordingPlanner(): { readonly provider: ModelProvider; readonly systems: string[] } {
  const systems: string[] = [];
  const provider: ModelProvider = {
    id: "recording-planner",
    supports: ["text"],
    billing: "free",
    async generate(request: ModelRequest) {
      if (request.agent.id === "society-goal-planner") systems.push(request.agent.instructions ?? "");
      return { content: JSON.stringify(PLAN) };
    },
  };
  return { provider, systems };
}

function runOptions(provider: ModelProvider, extra: Partial<SocietyRuntimeOptions> = {}): SocietyRuntimeOptions {
  return {
    roles: ROLES,
    emergenceProvider: createMockEmergenceProvider(),
    decompositionProvider: provider,
    workerExecutor: async (input) => `done ${input.subtaskId}`,
    checkQuotedCriteria: false,
    termination: { maxRounds: 10, maxMessages: 200, maxWallClockMs: 30_000, maxStallRounds: 3, perSubtaskMs: 10_000 },
    ...extra,
  };
}

describe("the planner is told how many members work at the same time and how a team splits its work", () => {
  it("at width 2 an executor society's planner text carries the width and every parts rule, in RULES", () => {
    const prompt = promptWithOptions(MEMBERS, "executor", { maxConcurrentSubtasks: 2 });
    const text = flat(prompt);
    for (const rule of EXECUTOR_PARTS_RULES) expect(text).toContain(rule);
    // The rules sit in RULES, after the dependsOn rule and before the answer format.
    expect(prompt.indexOf("- Up to 2 members work at the same time.")).toBeGreaterThan(prompt.indexOf("at most 6 subtasks."));
    expect(prompt.indexOf("- Up to 2 members work at the same time.")).toBeLessThan(prompt.indexOf("Respond with JSON only:"));
    // The answer format says where a chain's reason goes.
    expect(prompt).toContain(CHAIN_FORMAT);
    expect(prompt.indexOf(CHAIN_FORMAT)).toBeGreaterThan(prompt.indexOf("Respond with JSON only:"));
  });

  it("at width 3 a model society's planner text carries the width and the parts rules, with sections, not files", () => {
    const text = flat(promptWithOptions(MEMBERS, "model", { maxConcurrentSubtasks: 3 }));
    for (const rule of MODEL_PARTS_RULES) expect(text).toContain(rule);
    expect(text).toContain("- Every member can do every kind of work; a member's role is a point of view, not a limit.");
    expect(text).toContain("A chain without \"chainReason\" is not accepted.");
    expect(text).not.toContain("Two parts never write the same file.");
  });

  it("at width 2 an executor society is told to install dependencies in their own subtask first; a model society is not", () => {
    const rule = "- Dependencies and environments are installed by their own subtask before the parts, never inside parts that run at the same time.";
    const executorText = flat(promptWithOptions(MEMBERS, "executor", { maxConcurrentSubtasks: 2 }));
    expect(executorText).toContain(rule);
    // It comes after the parts rules and before the answer format.
    expect(executorText.indexOf(rule)).toBeGreaterThan(executorText.indexOf("- If the work is one indivisible piece"));
    expect(executorText.indexOf(rule)).toBeLessThan(executorText.indexOf("Respond with JSON only:"));
    expect(flat(promptWithOptions(MEMBERS, "model", { maxConcurrentSubtasks: 2 }))).not.toContain("Dependencies and environments");
  });

  it("runSociety at width 2 hands the planner the width and the parts rules", async () => {
    const { provider, systems } = recordingPlanner();
    await runSociety("Write a parser and a formatter, then review both", CANDIDATES, { societyId: "planner-width-2" },
      runOptions(provider, { maxConcurrentSubtasks: 2 }));
    expect(systems).toHaveLength(1);
    const text = flat(systems[0] ?? "");
    for (const rule of EXECUTOR_PARTS_RULES) expect(text).toContain(rule);
    expect(systems[0]).toContain(CHAIN_FORMAT);
  });
});

describe("at width 1 the planner's text is today's, byte for byte", () => {
  it("the executor prompt equals today's text with no options and with a width of 1", () => {
    expect(societyPlannerSystemPrompt(MEMBERS, "executor")).toBe(TODAY_EXECUTOR_PROMPT);
    expect(promptWithOptions(MEMBERS, "executor", { maxConcurrentSubtasks: 1 })).toBe(TODAY_EXECUTOR_PROMPT);
    expect(promptWithOptions(MEMBERS, "executor", {})).toBe(TODAY_EXECUTOR_PROMPT);
  });

  it("the model and placeholder prompts at width 1 equal the call without options", () => {
    for (const execution of ["model", "placeholder"] as const) {
      expect(promptWithOptions(MEMBERS, execution, { maxConcurrentSubtasks: 1 })).toBe(societyPlannerSystemPrompt(MEMBERS, execution));
      expect(societyPlannerSystemPrompt(MEMBERS, execution)).not.toContain("at the same time");
      expect(societyPlannerSystemPrompt(MEMBERS, execution)).not.toContain("chainReason");
    }
  });

  it("runSociety with the width unset or 1 hands the planner the text it gets without options", async () => {
    const expected = societyPlannerSystemPrompt(RUN_MEMBERS, "executor");
    for (const extra of [{}, { maxConcurrentSubtasks: 1 }]) {
      const { provider, systems } = recordingPlanner();
      await runSociety("Write a parser and a formatter, then review both", CANDIDATES, { societyId: "planner-width-1" },
        runOptions(provider, extra));
      expect(systems).toEqual([expected]);
    }
  });
});

describe("the result lists the waves", () => {
  it("a scripted two-wave plan: the two independent subtasks in wave 0, the one that needs both in wave 1", async () => {
    for (const width of [1, 2]) {
      const result = await runSociety("Write a parser and a formatter, then review both", CANDIDATES, { societyId: `waves-${width}` },
        runOptions(createMockDecompositionProvider(PLAN_SUBTASKS), { maxConcurrentSubtasks: width }));
      const waves = (result as { readonly waves?: unknown }).waves;
      expect(waves).toEqual([
        { index: 0, subtaskIds: ["subtask-1", "subtask-2"] },
        { index: 1, subtaskIds: ["subtask-3"] },
      ]);
      expect(result.subtaskExecution?.map((row) => row.state)).toEqual(["done", "done", "done"]);
    }
  });
});

describe("a named owner wins at every width", () => {
  it("the planner's owner wins over the role match; an unnamed part goes to the role match at width 1 and to the first free member in society order above it", async () => {
    for (const width of [1, 2]) {
      const { provider } = recordingPlanner();
      const result = await runSociety("Write a parser and a formatter, then review both", CANDIDATES, { societyId: `owners-${width}` },
        runOptions(provider, { maxConcurrentSubtasks: width }));
      const owners = Object.fromEntries((result.subtaskExecution ?? []).map((row) => [row.subtaskId, row.assignee]));
      // subtask-1 is an implement part the planner gave to the critic: the planner's owner wins.
      expect(owners["subtask-1"]).toBe("agent-gamma");
      // subtask-2 is an implement part with no owner. At width 1 the implementer gets it by role. At width 2 it goes
      // to the first member in society order not yet busy in its wave: the researcher (the critic is busy).
      expect(owners["subtask-2"]).toBe(width === 1 ? "agent-beta" : "agent-alpha");
    }
  });
});
