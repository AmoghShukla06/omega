// A team's default width, and what a person is told when a team ends on a merge conflict it did not settle, through
// createHarnessAgent itself (as society-team-folder.test.ts runs a team) and through the CLI's `run`:
//   - the society profile, with no width set by its caller, runs three members at a time: a first wave of three parts has
//     three member runs in flight at once (from the member-run rows' start and end times), each in core's copy of the
//     task folder;
//   - a run core carried out through its own fallback lanes (the planner answered "single", or its reply did not parse
//     as a plan) with no conflict and no failed part ends completed on its answer, as at a width of 1, and its record
//     says the plan was substituted (core's planSubstituted); with a failed part it ends failed, the part's reason in
//     its answer; so does one whose integrating run did not integrate, or whose completion check did not pass;
//   - a chain with no chainReason is not accepted by default (core's requireChainReason, on above a width of 1): core runs
//     its own fallback lanes, the run is completed on its answer, and its record says why (chain-without-reason); with
//     `society.requireChainReason: false` the team runs it in chain order, one part after the other;
//   - members are offered ask_member by default (core's askMember); `society.askMember: false` offers it to none;
//   - two parts that write one path differently end the run failed, and the run's error and its answer both carry the
//     sentence naming the path and the folder each member's version is saved in, then what to do next; the parts
//     (subtask ids) are in the record beside it, not in the sentence;
//   - more than three such paths are named as the first three "and N more";
//   - when core saved only some members' versions, the sentence says so, then the folder and what to do next;
//   - when the run made the task's folder (the caller gave none), the sentence also says that folder is among the system's
//     temporary files: runSocietyTask says it when its option says so (set by hand in two tests here), and
//     createHarnessAgent sets that option when it made the folder in the system's temporary folder (the CLI test with no
//     --workdir), not when it made it under a workdirRoot its caller chose;
//   - a run canceled or stopped at its limit after such a conflict keeps that as its error, and its answer does not
//     carry the conflict sentence;
//   - a run stopped by the team's own spend budget or call limit reads budget_exhausted, with or without a conflict open;
//   - `agent-harness run` on such a team prints that sentence with the answer and on its status line, and exits 1: with
//     --workdir without the temporary-folder sentence, with no --workdir with it; on a team whose part failed, its status
//     line gives core's line for that part as the error.
// Core's real society engine, the real file tools and real sandboxes run; only the model is scripted (and, for the
// runSocietyTask tests, the member runner, which writes real files). For the CLI the test seam is createHarnessAgent: a
// call with no provider (the CLI's, which passes a model spec) gets this file's scripted model and the lean components,
// and keeps the society (its width) of the profile the CLI resolved. Every folder is under a temporary root of this
// test's own, removed after each test; the CLI run with no --workdir makes its task folder there, as the system's
// temporary folder (TMPDIR) for that run.

import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelProvider, ModelRequest, ModelResponse, SocietyRunResult } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import type { AgentTaskInput, AgentTaskResult } from "./contract.js";
import type { CreateHarnessAgentOptions } from "./create-harness-agent.js";
import type { HarnessProfile, SocietyConfig } from "./profiles.js";

// The scripted model the CLI's run gets through the seam below; set by the CLI tests only.
const cliRun = vi.hoisted(() => ({ provider: undefined as ModelProvider | undefined }));

vi.mock("@omega/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@omega/core")>();
  // cli.ts freezes the process's built-in prototypes when it is imported; in a test worker it would freeze the runner's own.
  return { ...actual, hardenOmegaEntryPoint: () => undefined };
});

vi.mock("./create-harness-agent.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./create-harness-agent.js")>();
  const { leanProfile: lean } = await import("./profiles.js");
  return {
    ...actual,
    // Only the CLI's call has no provider: it gets the scripted model and the lean components, and keeps its profile's society.
    createHarnessAgent: (options: CreateHarnessAgentOptions = {}) =>
      options.provider !== undefined || cliRun.provider === undefined || options.profile === undefined
        ? actual.createHarnessAgent({ sandboxKind: "local", ...options })
        : actual.createHarnessAgent({ ...options, provider: cliRun.provider, profile: { ...options.profile, organs: lean().organs, webSearch: false }, sandboxKind: "local" })
  };
});

// Imported after the mocks.
const { createHarnessAgent } = await import("./create-harness-agent.js");
const { leanProfile, societyProfile } = await import("./profiles.js");
const { runSocietyTask } = await import("./society.js");

// The society planner's system prompt (core's society-goal-planner.ts), which runSociety plans with.
const SOCIETY_PLANNER = "You are the planner for a society of agents";
// How the goal of the run that integrates the members' merged work starts (society.ts, integratingGoal).
const INTEGRATING = "Integrate the work of a society of agents into one final answer";
// The integrating run's subtask id, in its member-run row (society.ts).
const INTEGRATE = "(integrate)";
const GOAL = "Write the meeting notes in parts";

/** One part of the plan, the files its member writes, and the files it removes (the runSocietyTask tests' runner only). */
interface Part {
  readonly id: string;
  readonly objective: string;
  readonly owner: string;
  readonly writes: readonly { readonly path: string; readonly content: string }[];
  readonly removes?: readonly string[];
}

// Three parts with no dependency between them, one per member of the default roster: core puts them in one wave.
const AGENDA: Part = { id: "agenda", objective: "Write the agenda to agenda.md", owner: "harness:researcher", writes: [{ path: "agenda.md", content: "Agenda\n" }] };
const OWNERS: Part = { id: "owners", objective: "Write the owners to owners.md", owner: "harness:implementer", writes: [{ path: "owners.md", content: "Owners\n" }] };
const RISKS: Part = { id: "risks", objective: "Write the risks to risks.md", owner: "harness:critic", writes: [{ path: "risks.md", content: "Risks\n" }] };

// Two parts that write one path differently.
const FIRST_DRAFT: Part = { id: "first-draft", objective: "Write the first draft of notes.md", owner: "harness:researcher", writes: [{ path: "notes.md", content: "first draft\n" }] };
const SECOND_DRAFT: Part = { id: "second-draft", objective: "Write the second draft of notes.md", owner: "harness:implementer", writes: [{ path: "notes.md", content: "second draft\n" }] };

// Two parts that write four paths differently.
const FOUR_PATHS = ["a.md", "b.md", "c.md", "d.md"];
const FIRST_SET: Part = { id: "first-set", objective: "Write the first version of the four notes", owner: "harness:researcher", writes: FOUR_PATHS.map((path) => ({ path, content: `first ${path}\n` })) };
const SECOND_SET: Part = { id: "second-set", objective: "Write the second version of the four notes", owner: "harness:implementer", writes: FOUR_PATHS.map((path) => ({ path, content: `second ${path}\n` })) };

// A file the task starts with, and two parts that change it differently: one rewrites it, one removes it. Core saves the
// rewritten version and has nothing to save for the removal, so only some members' versions are saved.
const SEEDED = { path: "notes.md", contents: "seeded notes\n" };
const REWRITE: Part = { id: "rewrite", objective: "Rewrite notes.md", owner: "harness:researcher", writes: [{ path: "notes.md", content: "rewritten notes\n" }] };
const REMOVE: Part = { id: "remove", objective: "Remove notes.md", owner: "harness:implementer", writes: [], removes: ["notes.md"] };

const textOf = (message: ModelRequest["messages"][number]): string =>
  typeof message.content === "string" ? message.content : JSON.stringify(message.content);

/**
 * The scripted model of a team: the planner gets the plan; the society's own calls (no tools) get "ok"; the integrating
 * run answers at once and writes nothing, so a conflict stays unsettled; a member run calls `file_write` for each file
 * its part names, after `beforeWrites` lets it, and once the results are back, answers. `onCall` sees every request first.
 */
function teamModel(parts: readonly Part[], beforeWrites?: () => Promise<void>, onCall?: (request: ModelRequest) => void) {
  const plan = JSON.stringify({
    mode: "society",
    rationale: "split the notes into parts",
    subtasks: parts.map((part) => ({
      id: part.id, objective: part.objective, role: "implement", owner: part.owner, dependsOn: [], successCriterion: `${part.id} written`
    }))
  });
  return functionModel({
    id: "society-default-width",
    respond: async (request: ModelRequest) => {
      onCall?.(request);
      if (request.messages.map(textOf).join("\n").includes(SOCIETY_PLANNER)) return plan;
      if ((request.tools ?? []).length === 0) return "ok";
      const asked = request.messages.filter((message) => message.role === "user").map(textOf).join("\n");
      if (asked.includes(INTEGRATING)) return "The notes are integrated.";
      const part = parts.find((candidate) => asked.includes(candidate.objective));
      if (part === undefined) return "ok";
      if (request.messages.some((message) => message.role === "tool")) return `${part.id} done.`;
      await beforeWrites?.();
      return {
        content: "",
        toolCalls: part.writes.map((file, index) => ({ id: `${part.id}-write-${index}`, name: "file_write", arguments: { path: file.path, content: file.content } }))
      };
    }
  });
}

// What the integrating run answers in the substituted-plan tests: with nothing failed, core's answer is this text alone.
const INTEGRATED = "The notes are integrated.";

/**
 * The scripted model of a team whose planner gives `plannerReply` (in the substituted-plan tests, a reply core does not
 * run as given, so core runs its own fallback lane). A member (a run with tools that is not the integrating run) answers
 * `memberReply` (empty: no answer, so its part fails); the integrating run answers `integratingReply` (empty: no answer,
 * so it does not integrate); the society's own calls get "ok".
 */
function substitutedModel(plannerReply: string, memberReply: string, integratingReply: string = INTEGRATED) {
  return functionModel({
    id: "society-substituted-plan",
    respond: async (request: ModelRequest) => {
      if (request.messages.map(textOf).join("\n").includes(SOCIETY_PLANNER)) return plannerReply;
      if ((request.tools ?? []).length === 0) return "ok";
      const asked = request.messages.filter((message) => message.role === "user").map(textOf).join("\n");
      return asked.includes(INTEGRATING) ? integratingReply : memberReply;
    }
  });
}

// The planner judges the task one piece of work.
const SINGLE_ANSWER = JSON.stringify({ mode: "single" });
// A planner reply that does not parse as a plan: core plans nothing from it and runs its own fallback lane.
const UNPARSEABLE_REPLY = "I would split the notes into an agenda, owners and risks, then review them.";
// A chain of two parts that gives no chainReason: core refuses it by default; with `requireChainReason: false` the team runs it as a chain.
const REASONLESS_CHAIN = JSON.stringify({
  mode: "society",
  rationale: "draft the notes, then review them",
  subtasks: [
    { id: "draft", objective: "Draft the meeting notes in notes.md", role: "implement", owner: "harness:implementer", dependsOn: [], successCriterion: "notes.md drafted" },
    { id: "review", objective: "Review the drafted meeting notes in notes.md", role: "review", owner: "harness:critic", dependsOn: ["draft"], successCriterion: "notes.md reviewed" }
  ]
});

/** Core's own run result, as the harness keeps it (`transcriptRef.society`). */
const coreOf = (result: AgentTaskResult): SocietyRunResult => (result.transcriptRef as { readonly society: SocietyRunResult }).society;
/** The codes of core's decomposition diagnostics for the run. */
const diagnosticCodes = (result: AgentTaskResult): string[] => (coreOf(result).decompositionDiagnostics ?? []).map((diagnostic) => diagnostic.code);

/** A member runner that writes and removes, in its task's workdir, what its part names, and answers; the integrating run changes nothing. */
const writingRunner = (parts: readonly Part[]) => async (task: AgentTaskInput): Promise<AgentTaskResult> => {
  const subtask = String(task.metadata?.["subtaskId"]);
  const part = parts.find((candidate) => candidate.id === subtask);
  for (const file of part?.writes ?? []) writeFileSync(join(task.workdir!, file.path), file.content);
  for (const path of part?.removes ?? []) unlinkSync(join(task.workdir!, path));
  return { taskId: task.taskId, status: "completed", output: `${subtask} done`, turns: 1, toolCalls: 0, toolsUsed: [], toolFailures: 0, artifacts: [], startedAtMs: 0, endedAtMs: 1 };
};

/**
 * Holds each caller until `size` callers have arrived, then lets every one go a moment later, so each run that started
 * has started before any of them ends. With fewer callers in flight, the first to wait lets them go after `fallbackMs`,
 * so a run at a lower width finishes and the test fails on what it measured, never on its timeout.
 */
function gate(size: number, fallbackMs: number): () => Promise<void> {
  let arrived = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let open: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return async () => {
    arrived += 1;
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(open, arrived >= size ? 2 : fallbackMs);
    await opened;
  };
}

/** The most part runs (not the integrating run) in flight at once, from the result's member-run rows. */
function mostInFlight(rows: readonly { readonly subtaskId: string; readonly startedAtMs: number; readonly endedAtMs: number }[]): number {
  const parts = rows.filter((row) => row.subtaskId !== INTEGRATE);
  return Math.max(0, ...parts.map((row) => parts.filter((other) => other.startedAtMs <= row.startedAtMs && row.startedAtMs < other.endedAtMs).length));
}

/** A society profile whose components make no model calls of their own (the lean set); its width the profile's own unless given. */
const teamProfile = (width?: number): HarnessProfile =>
  societyProfile({ organs: leanProfile().organs, webSearch: false, ...(width !== undefined ? { society: { maxConcurrentSubtasks: width } } : {}) });

/** `profile` with the rewriting integrator: one integrating run in the merged workdir, whose answer is the team's. */
const rewriting = (profile: HarnessProfile): HarnessProfile =>
  ({ ...profile, society: { ...(profile.society as SocietyConfig), integratorMode: "rewrite" } });

/** teamProfile with the society given (its width, its call limit), and the profile's spend budget when one is given. */
function budgetedTeamProfile(society: SocietyConfig, spendBudget?: { readonly maxRunTokens: number }): HarnessProfile {
  const base = teamProfile();
  return { ...base, society, ...(spendBudget !== undefined ? { governance: { ...base.governance, spendBudget } } : {}) };
}

const tokens = (inputTokens: number, outputTokens: number) => ({ inputTokens, outputTokens, totalTokens: inputTokens + outputTokens });

/**
 * A scripted model a hard spend ledger accepts (it honors maxOutputTokens and bounds a request's input at 5 tokens), for a
 * team of the agenda and the owners: the planner gets that plan (50 tokens), the agenda's member answers (120 tokens), and
 * the owners' member lists its folder with a reply that leaves 2 tokens of `limit`, so the budget refuses its next call
 * before it is sent; the society's other calls get "ok". Every reply's tokens count toward what is left.
 */
function spendingModel(limit: number): ModelProvider {
  let served = 0;
  const plan = JSON.stringify({
    mode: "society",
    rationale: "split the notes into parts",
    subtasks: [AGENDA, OWNERS].map((part) => ({ id: part.id, objective: part.objective, role: "implement", owner: part.owner, dependsOn: [], successCriterion: `${part.id} written` }))
  });
  const reply = (response: ModelResponse): ModelResponse => {
    served += response.usage?.totalTokens ?? 0;
    return response;
  };
  return {
    id: "society-default-width-spend",
    supports: ["text"],
    billing: "free",
    honorsMaxOutputTokens: true,
    hardBudget: { estimateInputTokens: () => 5 },
    generate: async (request: ModelRequest) => {
      if (request.messages.map(textOf).join("\n").includes(SOCIETY_PLANNER)) return reply({ content: plan, usage: tokens(40, 10) });
      if ((request.tools ?? []).length === 0) return reply({ content: "ok", usage: tokens(2, 1) });
      const asked = request.messages.filter((message) => message.role === "user").map(textOf).join("\n");
      if (asked.includes(AGENDA.objective)) return reply({ content: "agenda done.", usage: tokens(100, 20) });
      return reply({ content: "", toolCalls: [{ id: "owners-list", name: "file_list", arguments: { dir: "." } }], usage: tokens(limit - 2 - served - 1, 1) });
    }
  };
}

/** Counts a team's model calls (as teamModel's `onCall`): `beforeIntegrating()` is how many came before the integrating run's first. */
function callCounter() {
  let calls = 0;
  let before: number | undefined;
  return {
    onCall: (request: ModelRequest): void => {
      const asked = request.messages.filter((message) => message.role === "user").map(textOf).join("\n");
      if (before === undefined && (request.tools ?? []).length > 0 && asked.includes(INTEGRATING)) before = calls;
      calls += 1;
    },
    beforeIntegrating: (): number | undefined => before
  };
}

/** What a person is told when members changed `named` differently and the team did not settle it: the folder, then what to do next. */
const conflictSentence = (named: string, folder: string | undefined): string =>
  `Members changed ${named} in different ways and the team did not settle them, so the run stopped. Each member's version is saved in ${folder}. ` +
  "To continue, compare the members' versions in that folder, put the one you want in place, and run again.";
/** The same when core saved only some members' versions (the partial-case words). */
const partialSentence = (named: string, folder: string | undefined): string =>
  `Members changed ${named} in different ways and the team did not settle them, so the run stopped. Some members' versions are saved in ${folder}. ` +
  "To continue, compare the members' versions in that folder, put the one you want in place, and run again.";
/** Said after either when the run made the task's folder because the caller gave none. */
const TEMPORARY = " That folder is among the system's temporary files and may be removed; copy what you need first.";

/** The paths of the conflicts the run left open, from its record. */
const openPaths = (result: AgentTaskResult): string[] | undefined =>
  result.societyWork?.workDirectory?.conflicts.filter((conflict) => conflict.resolved !== true).map((conflict) => conflict.path);

const roots: string[] = [];
function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), "harness-default-width-"));
  roots.push(root);
  return root;
}
/** A folder the caller gives as the task's workdir, under `root`, so core's folder beside it is under `root` too. */
function givenWorkdir(root: string): string {
  const workdir = join(root, "given");
  mkdirSync(workdir);
  return workdir;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("createHarnessAgent: the society profile's default width is 3", () => {
  it("a society profile that sets no width runs a first wave of three parts with three members in flight at once", async () => {
    const root = scratch();
    const provider = teamModel([AGENDA, OWNERS, RISKS], gate(3, 5_000));
    const result = await createHarnessAgent({ profile: teamProfile(), provider, workdirRoot: root, sandboxKind: "local" })
      .runTask({ taskId: "default-width", goal: GOAL });
    const rows = result.societyMemberRuns ?? [];
    expect({
      mostInFlight: mostInFlight(rows),
      societyWidth: result.societyWidth,
      firstWave: [...(result.societyWork?.waves?.[0]?.subtaskIds ?? [])].sort(),
      status: result.status,
      error: result.error
    }).toStrictEqual({
      mostInFlight: 3,
      societyWidth: { asked: 3, ran: 3 },
      firstWave: ["agenda", "owners", "risks"],
      status: "completed",
      error: undefined
    });
    expect(rows.filter((row) => row.subtaskId !== INTEGRATE).map((row) => row.subtaskId).sort()).toEqual(["agenda", "owners", "risks"]);
  }, 60_000);
});

describe("createHarnessAgent: a team core ran through its own fallback lanes, at the default width with a workdir", () => {
  it("the planner answered \"single\" and nothing failed: the run is completed on its answer, and the record says the plan was substituted", async () => {
    const root = scratch();
    const result = await createHarnessAgent({ profile: teamProfile(), provider: substitutedModel(SINGLE_ANSWER, "ok"), workdirRoot: root, sandboxKind: "local" })
      .runTask({ taskId: "single-answer", goal: GOAL, workdir: givenWorkdir(root) });
    // No integrating run (the verifier-only default): the answer is core's, the fallback member's reply.
    expect(result.output).toContain("ok");
    expect({
      status: result.status,
      error: result.error,
      output: result.output,
      societyWidth: result.societyWidth,
      planSubstituted: result.societyWork?.planSubstituted,
      core: { status: coreOf(result).status, planSubstituted: coreOf(result).planSubstituted, unfinished: coreOf(result).unfinishedSubtasks }
    }).toStrictEqual({
      status: "completed",
      error: undefined,
      output: coreOf(result).finalAnswer,
      societyWidth: { asked: 3, ran: 3 },
      planSubstituted: true,
      core: { status: "partial", planSubstituted: true, unfinished: [] }
    });
    expect(diagnosticCodes(result)).toContain("decomposition-substituted");
  }, 60_000);

  it("the planner gave a chain with no chainReason, its society.requireChainReason false, and nothing failed: the team runs it in chain order, the run is completed on its answer, and the plan was not substituted", async () => {
    const root = scratch();
    const result = await createHarnessAgent({ profile: budgetedTeamProfile({ maxConcurrentSubtasks: 3, requireChainReason: false }), provider: substitutedModel(REASONLESS_CHAIN, "ok"), workdirRoot: root, sandboxKind: "local" })
      .runTask({ taskId: "reasonless-chain", goal: GOAL, workdir: givenWorkdir(root) });
    const rows = result.societyMemberRuns ?? [];
    const draft = rows.find((row) => row.subtaskId === "draft");
    const review = rows.find((row) => row.subtaskId === "review");
    expect({
      status: result.status,
      error: result.error,
      planSubstituted: result.societyWork?.planSubstituted,
      core: { status: coreOf(result).status, planSubstituted: coreOf(result).planSubstituted },
      draftEndedBeforeReviewStarted: draft !== undefined && review !== undefined && draft.endedAtMs <= review.startedAtMs,
      mostInFlight: mostInFlight(rows)
    }).toStrictEqual({
      status: "completed",
      error: undefined,
      planSubstituted: undefined,
      core: { status: "completed", planSubstituted: undefined },
      draftEndedBeforeReviewStarted: true,
      mostInFlight: 1
    });
    // No integrating run (the verifier-only default): the answer is core's, the parts' replies joined.
    expect(result.output).toBe(coreOf(result).finalAnswer);
    expect(result.output).toContain("ok");
    expect(result.output).not.toContain(INTEGRATED);
    expect(diagnosticCodes(result)).not.toContain("chain-without-reason");
    expect(diagnosticCodes(result)).not.toContain("decomposition-substituted");
  }, 60_000);

  it("the planner gave a chain with no chainReason and nothing failed: by default core does not accept it and runs its own fallback lanes, the run is completed on its answer, and the record says why", async () => {
    const root = scratch();
    const result = await createHarnessAgent({ profile: teamProfile(), provider: substitutedModel(REASONLESS_CHAIN, "ok"), workdirRoot: root, sandboxKind: "local" })
      .runTask({ taskId: "reasonless-chain-default", goal: GOAL, workdir: givenWorkdir(root) });
    // No integrating run (the verifier-only default): the answer is core's, the fallback members' replies joined.
    expect(result.output).toContain("ok");
    expect(result.output).not.toContain(INTEGRATED);
    expect({
      status: result.status,
      error: result.error,
      output: result.output,
      societyWidth: result.societyWidth,
      planSubstituted: result.societyWork?.planSubstituted,
      core: { status: coreOf(result).status, planSubstituted: coreOf(result).planSubstituted, unfinished: coreOf(result).unfinishedSubtasks }
    }).toStrictEqual({
      status: "completed",
      error: undefined,
      output: coreOf(result).finalAnswer,
      societyWidth: { asked: 3, ran: 3 },
      planSubstituted: true,
      core: { status: "partial", planSubstituted: true, unfinished: [] }
    });
    // Why: the chain gave no reason; and what ran instead: core's own fallback lanes, not the planner's two steps.
    expect(diagnosticCodes(result)).toContain("chain-without-reason");
    expect(diagnosticCodes(result)).toContain("decomposition-substituted");
    expect((result.societyMemberRuns ?? []).map((row) => row.subtaskId)).not.toContain("draft");
  }, 60_000);

  it("the planner's reply did not parse as a plan and nothing failed: the run is completed on its answer, and the record says the plan was substituted", async () => {
    const root = scratch();
    const result = await createHarnessAgent({ profile: teamProfile(), provider: substitutedModel(UNPARSEABLE_REPLY, "ok"), workdirRoot: root, sandboxKind: "local" })
      .runTask({ taskId: "unparseable-reply", goal: GOAL, workdir: givenWorkdir(root) });
    // No integrating run (the verifier-only default): the answer is core's, the fallback member's reply.
    expect(result.output).toContain("ok");
    expect({
      status: result.status,
      error: result.error,
      output: result.output,
      planSubstituted: result.societyWork?.planSubstituted,
      core: { status: coreOf(result).status, planSubstituted: coreOf(result).planSubstituted, unfinished: coreOf(result).unfinishedSubtasks }
    }).toStrictEqual({
      status: "completed",
      error: undefined,
      output: coreOf(result).finalAnswer,
      planSubstituted: true,
      core: { status: "partial", planSubstituted: true, unfinished: [] }
    });
    expect(diagnosticCodes(result)).toContain("decomposition-substituted");
  }, 60_000);

  it("the planner's reply did not parse as a plan and its part failed: the run ends failed, with that part's reason in its answer", async () => {
    const root = scratch();
    const result = await createHarnessAgent({ profile: teamProfile(), provider: substitutedModel(UNPARSEABLE_REPLY, ""), workdirRoot: root, sandboxKind: "local" })
      .runTask({ taskId: "unparseable-failed", goal: GOAL, workdir: givenWorkdir(root) });
    const [part, ...others] = coreOf(result).unfinishedSubtasks ?? [];
    expect({ status: result.status, planSubstituted: result.societyWork?.planSubstituted, partState: part?.state, others })
      .toStrictEqual({ status: "failed", planSubstituted: true, partState: "failed", others: [] });
    expect(result.output).toContain(`- ${part!.subtaskId}, owned by ${part!.assignee}, ${part!.state}: ${part!.reason}`);
  }, 60_000);

  it("a substituted run whose part failed ends failed, with that part's reason in its answer", async () => {
    const root = scratch();
    const result = await createHarnessAgent({ profile: teamProfile(), provider: substitutedModel(SINGLE_ANSWER, ""), workdirRoot: root, sandboxKind: "local" })
      .runTask({ taskId: "single-failed", goal: GOAL, workdir: givenWorkdir(root) });
    const [part, ...others] = coreOf(result).unfinishedSubtasks ?? [];
    expect({ status: result.status, planSubstituted: result.societyWork?.planSubstituted, partState: part?.state, others })
      .toStrictEqual({ status: "failed", planSubstituted: true, partState: "failed", others: [] });
    // The part's reason as core recorded it, in core's line of the answer for each part not done.
    expect(result.output).toContain(`- ${part!.subtaskId}, owned by ${part!.assignee}, ${part!.state}: ${part!.reason}`);
  }, 60_000);

  /** Core's record of what decides a substituted run's status, besides its plan: parts not done, conflicts, merges, integration, check. */
  const coreStatusOf = (result: AgentTaskResult) => {
    const core = coreOf(result);
    return {
      status: core.status,
      planSubstituted: core.planSubstituted,
      unfinished: core.unfinishedSubtasks,
      openConflicts: (core.workDirectory?.conflicts ?? []).filter((conflict) => conflict.resolved !== true).length,
      unmerged: (core.workDirectory?.merges ?? []).filter((merge) => merge.failed !== undefined || merge.notMerged !== undefined).length,
      integration: core.integration?.outcome,
      checkPassed: core.completionCheck?.passed
    };
  };

  it("a substituted run whose every part was done but whose integrating run did not integrate (it gave no answer) ends failed", async () => {
    const root = scratch();
    const result = await createHarnessAgent({ profile: rewriting(teamProfile()), provider: substitutedModel(SINGLE_ANSWER, "ok", ""), workdirRoot: root, sandboxKind: "local" })
      .runTask({ taskId: "single-not-integrated", goal: GOAL, workdir: givenWorkdir(root) });
    // Only the integration keeps it from completed: no part left, no conflict, nothing unmerged, and the check passed.
    expect({ status: result.status, planSubstituted: result.societyWork?.planSubstituted, core: coreStatusOf(result) }).toStrictEqual({
      status: "failed",
      planSubstituted: true,
      core: { status: "partial", planSubstituted: true, unfinished: [], openConflicts: 0, unmerged: 0, integration: "failed", checkPassed: true }
    });
  }, 60_000);

  it("a substituted run whose every part was done and integrated but whose completion check did not pass (a required output is missing) ends failed", async () => {
    const root = scratch();
    // The rewriting integrator, so the parts were integrated and only the check keeps the run from completed.
    const result = await createHarnessAgent({ profile: rewriting(teamProfile()), provider: substitutedModel(SINGLE_ANSWER, "ok"), workdirRoot: root, sandboxKind: "local" })
      .runTask({ taskId: "single-check-not-passed", goal: GOAL, workdir: givenWorkdir(root), requiredOutputs: ["summary.md"] });
    // Only the check keeps it from completed: no part left, no conflict, nothing unmerged, and the parts were integrated.
    expect({ status: result.status, planSubstituted: result.societyWork?.planSubstituted, core: coreStatusOf(result) }).toStrictEqual({
      status: "failed",
      planSubstituted: true,
      core: { status: "partial", planSubstituted: true, unfinished: [], openConflicts: 0, unmerged: 0, integration: "integrated", checkPassed: false }
    });
  }, 60_000);
});

describe("createHarnessAgent: a team's members are offered ask_member by default", () => {
  /** The names of the tools offered on each member run's model calls (a call with tools that is not the integrating run). */
  async function memberToolNames(profile: HarnessProfile, taskId: string): Promise<string[][]> {
    const root = scratch();
    const offered: string[][] = [];
    const provider = teamModel([AGENDA, OWNERS], undefined, (request) => {
      const tools = (request.tools ?? []).map((tool) => tool.name);
      const asked = request.messages.filter((message) => message.role === "user").map(textOf).join("\n");
      if (tools.length > 0 && !asked.includes(INTEGRATING)) offered.push(tools);
    });
    const result = await createHarnessAgent({ profile, provider, workdirRoot: root, sandboxKind: "local" }).runTask({ taskId, goal: GOAL });
    expect(result.status).toBe("completed");
    return offered;
  }

  it("with no askMember set, every member run's model is offered ask_member (core's askMember, on by default)", async () => {
    const offered = await memberToolNames(teamProfile(), "ask-default");
    expect(offered.length).toBeGreaterThan(0);
    expect(offered.every((tools) => tools.includes("ask_member"))).toBe(true);
  }, 60_000);

  it("with society.askMember false, no member run's model is offered ask_member", async () => {
    const offered = await memberToolNames(budgetedTeamProfile({ maxConcurrentSubtasks: 3, askMember: false }), "ask-off");
    expect(offered.length).toBeGreaterThan(0);
    expect(offered.some((tools) => tools.includes("ask_member"))).toBe(false);
  }, 60_000);
});

describe("a team that ends on a merge conflict it did not settle says so, and what to do next", () => {
  it("two parts that write one path differently end the run failed; its error and its answer carry the sentence naming the path and the folder, and the parts stay in the record", async () => {
    const root = scratch();
    const result = await createHarnessAgent({ profile: teamProfile(3), provider: teamModel([FIRST_DRAFT, SECOND_DRAFT]), workdirRoot: root, sandboxKind: "local" })
      .runTask({ taskId: "one-conflict", goal: GOAL, workdir: givenWorkdir(root) });
    const kept = result.societyWork?.workDirectory?.conflictsDirectory;
    expect(kept).toBeDefined();
    const sentence = conflictSentence("notes.md", kept);
    expect({ status: result.status, error: result.error }).toStrictEqual({ status: "failed", error: sentence });
    // The answer's last paragraph, so every surface that prints the answer shows it.
    expect(result.output.slice(-(sentence.length + 2))).toBe(`\n\n${sentence}`);
    // The parts that changed the path are in the record beside the sentence.
    expect(result.societyWork?.workDirectory?.conflicts.map((conflict) => [conflict.path, conflict.members.map((member) => member.subtaskId).sort()]))
      .toEqual([["notes.md", ["first-draft", "second-draft"]]]);
    expect(existsSync(kept!)).toBe(true);
  }, 60_000);

  it("four conflicting paths are named as the first three and \"and 1 more\"; the record keeps all four", async () => {
    const root = scratch();
    const result = await createHarnessAgent({ profile: teamProfile(3), provider: teamModel([FIRST_SET, SECOND_SET]), workdirRoot: root, sandboxKind: "local" })
      .runTask({ taskId: "four-conflicts", goal: GOAL, workdir: givenWorkdir(root) });
    const kept = result.societyWork?.workDirectory?.conflictsDirectory;
    expect(kept).toBeDefined();
    const sentence = conflictSentence("a.md, b.md, c.md and 1 more", kept);
    expect({ status: result.status, error: result.error }).toStrictEqual({ status: "failed", error: sentence });
    expect(result.output.slice(-(sentence.length + 2))).toBe(`\n\n${sentence}`);
    expect(result.societyWork?.workDirectory?.conflicts.map((conflict) => conflict.path)).toEqual(FOUR_PATHS);
  }, 60_000);

  it("runSocietyTask with taskFolderMadeByRun set by hand: the sentence also says that folder is among the system's temporary files", async () => {
    const root = scratch();
    const parts = [FIRST_DRAFT, SECOND_DRAFT];
    const result = await runSocietyTask(
      { taskId: "made-folder", goal: GOAL, workdir: givenWorkdir(root) },
      { runner: writingRunner(parts), provider: teamModel(parts), config: { maxConcurrentSubtasks: 3 }, taskFolderMadeByRun: true }
    );
    const kept = result.societyWork?.workDirectory?.conflictsDirectory;
    expect(kept).toBeDefined();
    const sentence = `${conflictSentence("notes.md", kept)}${TEMPORARY}`;
    expect({ status: result.status, error: result.error }).toStrictEqual({ status: "failed", error: sentence });
    expect(result.output.slice(-(sentence.length + 2))).toBe(`\n\n${sentence}`);
  }, 60_000);

  it("createHarnessAgent made the task's folder under a workdirRoot its caller chose: the sentence does not say that folder is among the system's temporary files", async () => {
    const root = scratch();
    // No task workdir: createHarnessAgent makes the task's folder (omega-harness-*) under the caller's workdirRoot.
    const result = await createHarnessAgent({ profile: teamProfile(3), provider: teamModel([FIRST_DRAFT, SECOND_DRAFT]), workdirRoot: root, sandboxKind: "local" })
      .runTask({ taskId: "caller-root", goal: GOAL });
    const kept = result.societyWork?.workDirectory?.conflictsDirectory;
    expect(kept?.startsWith(`${root}/omega-harness-`)).toBe(true);
    const sentence = conflictSentence("notes.md", kept);
    expect({ status: result.status, error: result.error }).toStrictEqual({ status: "failed", error: sentence });
    expect(result.output.slice(-(sentence.length + 2))).toBe(`\n\n${sentence}`);
    expect(result.output).not.toContain(TEMPORARY.trim());
  }, 60_000);

  for (const madeByRun of [false, true]) {
    it(`core saved only some members' versions: the sentence says some are saved in the folder, then what to do next${madeByRun ? ", then (taskFolderMadeByRun set by hand) that the folder is among the system's temporary files" : ""}`, async () => {
      const root = scratch();
      const parts = [REWRITE, REMOVE];
      const result = await runSocietyTask(
        { taskId: `partial-save-${String(madeByRun)}`, goal: GOAL, workdir: givenWorkdir(root), seedFiles: [SEEDED] },
        { runner: writingRunner(parts), provider: teamModel(parts), config: { maxConcurrentSubtasks: 3 }, ...(madeByRun ? { taskFolderMadeByRun: true } : {}) }
      );
      const kept = result.societyWork?.workDirectory?.conflictsDirectory;
      expect(kept).toBeDefined();
      // Core's record: the rewritten version is saved; the removal has no version to save.
      expect(result.societyWork?.workDirectory?.conflicts.map((conflict) =>
        [conflict.path, conflict.members.map((member) => [member.subtaskId, member.change, member.savedPath !== undefined]).sort()]))
        .toEqual([["notes.md", [["remove", "deleted", false], ["rewrite", "changed", true]]]]);
      const sentence = `${partialSentence("notes.md", kept)}${madeByRun ? TEMPORARY : ""}`;
      expect({ status: result.status, error: result.error }).toStrictEqual({ status: "failed", error: sentence });
      expect(result.output.slice(-(sentence.length + 2))).toBe(`\n\n${sentence}`);
    }, 60_000);
  }
});

describe("a team whose run was canceled or stopped after a conflict: its error says why, and its answer has no conflict sentence", () => {
  it("canceled while the team integrates: the error is the cancel, the record keeps the open conflict, the answer does not say the conflict stopped the run", async () => {
    const root = scratch();
    const parts = [FIRST_DRAFT, SECOND_DRAFT];
    const controller = new AbortController();
    const write = writingRunner(parts);
    // The person cancels the run while the team integrates, after core has recorded the conflict.
    const runner = async (task: AgentTaskInput): Promise<AgentTaskResult> => {
      if (task.metadata?.["subtaskId"] === INTEGRATE) controller.abort(new Error("canceled by the person"));
      return write(task);
    };
    const result = await runSocietyTask(
      { taskId: "canceled-conflict", goal: GOAL, workdir: givenWorkdir(root), signal: controller.signal },
      // The rewriting integrator: the cancel comes during its integrating run.
      { runner, provider: teamModel(parts), config: { maxConcurrentSubtasks: 3, integratorMode: "rewrite" } }
    );
    expect({ status: result.status, canceled: result.error?.startsWith("society aborted: "), open: openPaths(result) })
      .toStrictEqual({ status: "canceled", canceled: true, open: ["notes.md"] });
    expect(result.output).not.toContain("Members changed");
  }, 60_000);

  it("stopped at the team's model-call limit: the run reads budget_exhausted, the error is the limit, the record keeps the open conflict, the answer does not say the conflict stopped the run", async () => {
    const root = scratch();
    const parts = [FIRST_DRAFT, SECOND_DRAFT];
    // As createHarnessAgent reports it when the team's call limit refused a call during the run (modelCalls, modelCallRefused).
    const result = await runSocietyTask(
      { taskId: "stopped-conflict", goal: GOAL, workdir: givenWorkdir(root) },
      { runner: writingRunner(parts), provider: teamModel(parts), config: { maxConcurrentSubtasks: 3, maxModelCalls: 5 }, modelCalls: () => 0, modelCallRefused: () => true }
    );
    expect({ status: result.status, error: result.error, open: openPaths(result) })
      .toStrictEqual({ status: "budget_exhausted", error: "society stopped at its model-call limit: 0 of 5 calls made (maxModelCalls:5)", open: ["notes.md"] });
    expect(result.output).not.toContain("Members changed");
  }, 60_000);
});

describe("createHarnessAgent: a team stopped by its own spend budget or call limit reads budget_exhausted", () => {
  it("stopped by its spend budget (a width of 1): budget_exhausted, the error names the budget, what was spent and the limit, and the finished work is kept", async () => {
    const root = scratch();
    const LIMIT = 1_000;
    const result = await createHarnessAgent({ profile: budgetedTeamProfile({ maxConcurrentSubtasks: 1 }, { maxRunTokens: LIMIT }), provider: spendingModel(LIMIT), workdirRoot: root, sandboxKind: "local" })
      .runTask({ taskId: "spend-stop", goal: GOAL });
    expect({ status: result.status, error: result.error, rows: result.societyMemberRuns?.map((row) => [row.subtaskId, row.status]) }).toStrictEqual({
      status: "budget_exhausted",
      error: `society stopped at its spend budget: ${LIMIT - 2} of ${LIMIT} tokens spent (spendBudget:maxRunTokens:${LIMIT})`,
      rows: [["agenda", "completed"], ["owners", "budget_exhausted"]]
    });
    expect(result.output).toContain("agenda done.");
  }, 60_000);

  it("stopped at its call limit with a merge conflict open (the default width): budget_exhausted, the error is the limit, the record keeps the conflict, and the answer shows it in core's own lines, without the conflict sentence", async () => {
    // How many calls the team makes before its integrating run's first, counted on a run of the same team with no limit.
    const counter = callCounter();
    const first = scratch();
    await createHarnessAgent({ profile: rewriting(teamProfile()), provider: teamModel([FIRST_DRAFT, SECOND_DRAFT], undefined, counter.onCall), workdirRoot: first, sandboxKind: "local" })
      .runTask({ taskId: "count-calls", goal: GOAL, workdir: givenWorkdir(first) });
    const limit = counter.beforeIntegrating();
    expect(limit).toBeGreaterThan(0);
    // With that limit, the integrating run's first call is refused after the wave's merge left notes.md open.
    const root = scratch();
    const result = await createHarnessAgent({ profile: budgetedTeamProfile({ maxConcurrentSubtasks: 3, maxModelCalls: limit!, integratorMode: "rewrite" }), provider: teamModel([FIRST_DRAFT, SECOND_DRAFT]), workdirRoot: root, sandboxKind: "local" })
      .runTask({ taskId: "call-limit-conflict", goal: GOAL, workdir: givenWorkdir(root) });
    const kept = result.societyWork?.workDirectory?.conflictsDirectory;
    expect({ status: result.status, error: result.error, open: openPaths(result), kept: kept !== undefined }).toStrictEqual({
      status: "budget_exhausted",
      error: `society stopped at its model-call limit: ${limit} of ${limit} calls made (maxModelCalls:${limit})`,
      open: ["notes.md"],
      kept: true
    });
    // Core's lines of the answer name the open path, the members that changed it, and the folder their versions are in.
    const [conflict] = result.societyWork?.workDirectory?.conflicts ?? [];
    const who = conflict!.members.map((member) => `${member.memberId} (${member.subtaskId})`).join(" and ");
    expect(result.output).toContain(
      `Not merged into the work directory:\n- notes.md: ${who} changed it differently; it keeps the version from before their wave.\n` +
      `The members' versions of these paths are saved in ${kept}, by wave (wave-0 first) and then by part.`
    );
    expect(result.output).not.toContain("Members changed");
  }, 60_000);
});

/**
 * `agent-harness <args>` run in process as its bin runs it, with `provider` as its model: the exit code it asked for and
 * what it printed. cli.ts runs its main() when it is imported, so each run imports it afresh.
 */
async function runCli(args: readonly string[], provider: ModelProvider): Promise<{ readonly code: unknown; readonly stdout: string; readonly stderr: string }> {
  cliRun.provider = provider;
  let stdout = "";
  let stderr = "";
  let exited: (code: unknown) => void = () => undefined;
  const exit = new Promise<unknown>((resolve) => { exited = resolve; });
  const out = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { stdout += String(chunk); return true; });
  const err = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => { stderr += String(chunk); return true; });
  const quit = vi.spyOn(process, "exit").mockImplementation(((code?: unknown) => { exited(code); }) as never);
  const argv = process.argv;
  process.argv = [argv[0]!, "agent-harness", ...args];
  try {
    vi.resetModules();
    await import("../cli.js");
    return { code: await exit, stdout, stderr };
  } finally {
    process.argv = argv;
    out.mockRestore();
    err.mockRestore();
    quit.mockRestore();
    cliRun.provider = undefined;
  }
}

/** Runs `run` with the system's temporary folder (os.tmpdir(), which reads TMPDIR) set to `dir`, then sets it back. */
async function withTmpdir<T>(dir: string, run: () => Promise<T>): Promise<T> {
  const before = process.env["TMPDIR"];
  process.env["TMPDIR"] = dir;
  try {
    return await run();
  } finally {
    if (before === undefined) delete process.env["TMPDIR"];
    else process.env["TMPDIR"] = before;
  }
}

/** The printed line that starts with the conflict sentence, and the folder it names. */
function conflictLine(stdout: string): { readonly line: string | undefined; readonly folder: string | undefined } {
  const line = stdout.split("\n").find((printed) => printed.startsWith("Members changed"));
  return { line, folder: line === undefined ? undefined : /saved in (.+?)\. To continue/.exec(line)?.[1] };
}

describe("agent-harness run: a team that ends on a merge conflict it did not settle", () => {
  it("with --workdir: prints the sentence with the answer on stdout and on the status line, without the temporary-folder sentence, and exits 1", async () => {
    const root = scratch();
    const workdir = givenWorkdir(root);
    // As `agent-harness run "<goal>" --profile society --workdir <dir>` is called: no width flag, so the profile's.
    const { code, stdout, stderr } = await runCli(["run", GOAL, "--profile", "society", "--workdir", workdir], teamModel([FIRST_DRAFT, SECOND_DRAFT]));
    const { line, folder } = conflictLine(stdout);
    expect({ code, line }).toStrictEqual({ code: 1, line: conflictSentence("notes.md", folder) });
    expect(folder?.startsWith(`${workdir}.society/omega-society-conflicts-`)).toBe(true);
    expect(existsSync(folder!)).toBe(true);
    expect(stderr).toContain(" status=failed ");
    expect(stderr).toContain(` error=${line}\n`);
    // The caller gave the folder, so nothing printed says it is among the system's temporary files.
    expect(stdout).not.toContain(TEMPORARY.trim());
    expect(stderr).not.toContain(TEMPORARY.trim());
  }, 60_000);

  it("with no --workdir: the run makes the task's folder, and the sentence on stdout and on the status line ends saying that folder is among the system's temporary files", async () => {
    const root = scratch();
    // As `agent-harness run "<goal>" --profile society` is called: createHarnessAgent makes the task's folder in the system's temporary folder.
    const { code, stdout, stderr } = await withTmpdir(root, () => runCli(["run", GOAL, "--profile", "society"], teamModel([FIRST_DRAFT, SECOND_DRAFT])));
    const { line, folder } = conflictLine(stdout);
    expect({ code, line }).toStrictEqual({ code: 1, line: `${conflictSentence("notes.md", folder)}${TEMPORARY}` });
    // Core's folder of versions is beside the task folder the run made (omega-harness-*), in the temporary folder.
    expect(folder?.startsWith(`${root}/omega-harness-`)).toBe(true);
    expect(folder).toMatch(/\/omega-harness-[^/]+\.society\/omega-society-conflicts-[^/]+$/);
    expect(existsSync(folder!)).toBe(true);
    expect(stderr).toContain(" status=failed ");
    expect(stderr).toContain(` error=${line}\n`);
  }, 60_000);
});

describe("agent-harness run: a team whose part failed", () => {
  it("the status line's error is core's line for the part not done, the words the answer on stdout gives, and the run exits 1", async () => {
    const root = scratch();
    // The planner answers "single" and the member of core's own lane gives no answer, so that part fails.
    const { code, stdout, stderr } = await runCli(["run", GOAL, "--profile", "society", "--workdir", givenWorkdir(root)], substitutedModel(SINGLE_ANSWER, ""));
    // Core's two lines of the answer for it: `Not done (1 of 1 parts):`, then `- <part>, owned by <member>, failed: <reason>`.
    const lines = stdout.split("\n");
    const header = lines.indexOf("Not done (1 of 1 parts):");
    const part = header < 0 ? undefined : lines[header + 1];
    expect({ code, header: header >= 0, part: /^- .+, owned by .+, failed: .+$/.test(part ?? "") }).toStrictEqual({ code: 1, header: true, part: true });
    expect(stderr).toContain(" status=failed ");
    expect(stderr).toContain(` error=Not done (1 of 1 parts): ${part}\n`);
  }, 60_000);
});
