// A task's own completion check (AgentTaskInput.completionCheck) on a single agent's run, through createHarnessAgent with
// leanProfile() and fullProfile() as the gate bridge sets them (webSearch off, 30 turns, no foraging, no tool forge), at
// each profile's default toolConcurrency (4):
//   (b) the agent writes the task's ten files, then its final reply is empty (and empty again on core's final-response
//       retry): with a check that passes, the run completes, and `taskCheck` records one passing check;
//   (b-control) the same run with no check stays failed;
//   (b2) the agent writes nine of the ten files and its final reply is empty: the check fails, the agent is sent back once
//        with the check's reason, writes the tenth and answers, and the run completes; both runs' tool calls are counted;
//   (b3) the repair run's final reply is empty and the check then passes: the run completes with the first run's answer
//        and tool calls;
//   (b4) the repair run calls a tool, then its final reply is empty, and the check then passes: the run's transcript holds
//        the check's message to the agent and the repair run's tool call and result, beside the first run's answer;
//   (c) a ten-file task: the agent reads all ten files in one reply, then answers without writing any; the check fails, the
//       agent is sent back once with the check's reason and still writes nothing: the run ends failed, with the reason;
//   (c2) the same task, where the agent writes all ten files once it has the check's reason: the run completes;
//   (d) a check that throws has not passed: the agent is sent back once, and the run fails with what the check threw.
// With fullProfile only:
//   (e) a check that passes completes the run also when the model skeptic refuted the answer; the receipt stays;
//   (e-control) with no check, that refuted answer completes as before, with no `taskCheck`.
// With an executed-spec profile:
//   (f1) an executed-spec profile that abstains with no isolated verifier offered still sends the agent back once.
// And when the repair run itself fails:
//   (g1) the repair run's model call throws: the first run's answer stays in `output`, the run is failed, and `taskCheck`
//        records the one failed verdict and the repair.
// And the failure a person reads:
//   (u1) a run whose check still fails after the agent was sent back: `status` failed, `failureCode` task_check_failed,
//        and `error` is one sentence with the check's reason and what to do next, which the bench's failure report does
//        not file as an environment error;
//   (u1b) a check that fails with no reason: the sentence says it gave no reason, and still gives the next step;
//   (u3) the bench's failure report classes a refuted run from its failure code first: a check reason that names the
//        workdir is filed as wrong_answer (or gave_up_early under that class's rule), not env_error; the same text with no
//        task-check failure code stays env_error.
// Only the model is scripted (a ModelProvider): a request from the agent "harness-skeptic" (the full profile's verifier)
// gets the case's verdict; every other request is the worker's, answered by the case's script from the transcript. The
// tools are core's own file_read and file_write. Every task folder is under a temporary root of this test's own, removed
// after each test.

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { JsonObject, ModelProvider, ModelRequest, ModelResponse } from "@omega/core";
import { classifyAttempt } from "../bench/failure-patterns.js";
import type { AttemptRecord } from "../bench/types.js";
import type { AgentTaskCompletionCheckContext, AgentTaskCompletionVerdict, AgentTaskInput, AgentTaskResult } from "./contract.js";
import { createHarnessAgent } from "./create-harness-agent.js";
import { alphaParityProfile, fullProfile, leanProfile, type HarnessProfile } from "./profiles.js";

const SKEPTIC = "harness-skeptic";
const VERIFIED = "VERDICT: CORRECT";
const FLAW = "the answer does not show the parts were solved";
const REFUTED = `VERDICT: WRONG\nFLAW: ${FLAW}`;

const PARTS = Array.from({ length: 10 }, (_, index) => `part_${String(index + 1).padStart(2, "0")}.py`);
const stub = (part: string): string => `# ${part}: replace this line with the solution.\n`;
const solved = (part: string): string => `# ${part}: solved.\ndef solve():\n    return "${part}"\n`;
const GOAL = "Solve each of the ten parts: replace the stub in every part_NN.py file with its solution, then answer.";

// The check's reason starts with these words, so the scripted model can tell that it was sent back with it.
const NOT_SOLVED = "These parts still hold their stub:";

/** A profile as the gate bridge sets it. */
const asBridgeSetsIt = (profile: HarnessProfile): HarnessProfile => ({
  ...profile,
  webSearch: false,
  maxTurns: 30,
  organs: { ...profile.organs, foraging: false, toolForgeEngine: false }
});

const PROFILES: ReadonlyArray<readonly [string, () => HarnessProfile]> = [
  ["leanProfile", () => asBridgeSetsIt(leanProfile())],
  ["fullProfile", () => asBridgeSetsIt(fullProfile())]
];

const textOf = (message: ModelRequest["messages"][number]): string =>
  typeof message.content === "string" ? message.content : JSON.stringify(message.content);
/** How many results of `tool` the request's transcript holds. */
const resultsOf = (request: ModelRequest, tool: string): number =>
  request.messages.filter((message) => message.role === "tool" && message.name === tool).length;
/** The worker was sent back with the check's reason. */
const sentBack = (request: ModelRequest): boolean =>
  request.messages.some((message) => message.role === "user" && textOf(message).includes(NOT_SOLVED));

/** One reply that calls `tool` once for each of `parts`. */
function calls(tool: "file_read" | "file_write", parts: readonly string[], tag: string): ModelResponse {
  return {
    content: "",
    toolCalls: parts.map((part, index) => ({
      id: `${tag}-${tool}-${index}`,
      name: tool,
      arguments: (tool === "file_read" ? { path: part } : { path: part, content: solved(part) }) as JsonObject
    }))
  };
}

/** The scripted model: the skeptic answers `verdict`; the worker answers `worker(request, call)`. */
function scriptedModel(verdict: string, worker: (request: ModelRequest, call: number) => ModelResponse): ModelProvider {
  let call = 0;
  return {
    id: "single-agent-task-check",
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      if (request.agent.id === SKEPTIC) return { content: verdict };
      call += 1;
      return worker(request, call);
    }
  };
}

const roots: string[] = [];
function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), "harness-single-agent-task-check-"));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** The ten-file task's folder, seeded with the ten stubs. */
function partsTask(taskId: string) {
  const workdir = join(scratch(), taskId);
  return {
    workdir,
    task: {
      taskId,
      goal: GOAL,
      workdir,
      seedFiles: PARTS.map((part) => ({ path: part, contents: stub(part) })),
      allowedTools: ["file_read", "file_write"]
    }
  };
}

/** The parts whose file still holds its stub. */
const unsolved = (workdir: string): string[] => PARTS.filter((part) => readFileSync(join(workdir, part), "utf8") === stub(part));

/** A completion check that passes once no part holds its stub; it records every input it is given and every result. */
function partsCheck(workdir: string) {
  const inputs: AgentTaskCompletionCheckContext[] = [];
  const results: AgentTaskCompletionVerdict[] = [];
  const check = async (input: AgentTaskCompletionCheckContext): Promise<AgentTaskCompletionVerdict> => {
    inputs.push(input);
    const left = unsolved(workdir);
    const result = left.length === 0 ? { passed: true } : { passed: false, reason: `${NOT_SOLVED} ${left.join(", ")}.` };
    results.push(result);
    return result;
  };
  return { check, inputs, results };
}

async function run(profile: HarnessProfile, provider: ModelProvider, task: AgentTaskInput): Promise<AgentTaskResult> {
  return createHarnessAgent({ profile, provider, workdirRoot: scratch(), sandboxKind: "local" }).runTask(task);
}

for (const [label, profileOf] of PROFILES) {
  describe(`createHarnessAgent with ${label} as the gate bridge sets it: a task's completion check decides the outcome`, () => {
    it("runs at the profile's default toolConcurrency, 4", () => {
      expect(profileOf().toolConcurrency).toBe(4);
    });

    it("(b) the agent writes the ten files and its final reply is empty: with a check that passes, the run completes", async () => {
      const { workdir, task } = partsTask("empty-reply-checked");
      const check = partsCheck(workdir);
      const provider = scriptedModel(VERIFIED, (request, call) =>
        resultsOf(request, "file_write") < PARTS.length ? calls("file_write", PARTS, `w${call}`) : { content: "" });
      const result = await run(profileOf(), provider, { ...task, completionCheck: check.check });
      expect(unsolved(workdir)).toStrictEqual([]);
      expect(check.inputs).toHaveLength(1);
      expect(check.inputs[0]).toMatchObject({ answer: "", workdir });
      expect(check.inputs[0]?.signal).toBeInstanceOf(AbortSignal);
      expect(result.status, result.error).toBe("completed");
      expect(result.error).toBeUndefined();
      expect(result.failureCode).toBeUndefined();
      expect(result.taskCheck).toStrictEqual({ status: "passed", checks: 1, repairs: 0 });
    }, 60_000);

    it("(b-control) the same run with no completion check stays failed", async () => {
      const { workdir, task } = partsTask("empty-reply-unchecked");
      const provider = scriptedModel(VERIFIED, (request, call) =>
        resultsOf(request, "file_write") < PARTS.length ? calls("file_write", PARTS, `w${call}`) : { content: "" });
      const result = await run(profileOf(), provider, task);
      expect(unsolved(workdir)).toStrictEqual([]);
      expect(result.status).toBe("failed");
      expect(result.output).toBe("");
      expect(result.error).toMatch(/no user-visible content/);
      expect(result.taskCheck).toBeUndefined();
    }, 60_000);

    it("(b2) nine files written and an empty reply: the check fails, the agent is sent back once, writes the tenth and completes", async () => {
      const { workdir, task } = partsTask("empty-reply-sent-back");
      const check = partsCheck(workdir);
      const nine = PARTS.slice(0, 9);
      // Set once the tenth write is asked for, so a repair run that lost the transcript still ends instead of looping.
      let tenthAsked = false;
      const provider = scriptedModel(VERIFIED, (request, call) => {
        if (!sentBack(request)) return resultsOf(request, "file_write") < nine.length ? calls("file_write", nine, `w${call}`) : { content: "" };
        if (tenthAsked) return { content: "Final answer: all ten parts are written." };
        tenthAsked = true;
        return calls("file_write", PARTS.slice(9), `w${call}`);
      });
      const result = await run(profileOf(), provider, { ...task, completionCheck: check.check });
      expect(check.results).toStrictEqual([{ passed: false, reason: `${NOT_SOLVED} part_10.py.` }, { passed: true }]);
      expect(check.inputs.map((input) => input.answer)).toStrictEqual(["", "Final answer: all ten parts are written."]);
      expect(unsolved(workdir)).toStrictEqual([]);
      expect(result.status, result.error).toBe("completed");
      expect(result.output).toBe("Final answer: all ten parts are written.");
      // Both runs' tool calls are counted: the first run's nine writes (it threw on its empty reply) and the tenth.
      expect(result.toolCalls).toBe(10);
      expect(result.taskCheck).toStrictEqual({ status: "passed", checks: 2, repairs: 1 });
    }, 60_000);

    it("(b3) the repair run's final reply is empty and the check then passes: the first run's answer and tool calls are kept", async () => {
      const { workdir, task } = partsTask("repair-reply-empty");
      let checks = 0;
      const inputs: AgentTaskCompletionCheckContext[] = [];
      const check = async (input: AgentTaskCompletionCheckContext): Promise<AgentTaskCompletionVerdict> => {
        inputs.push(input);
        checks += 1;
        return checks === 1 ? { passed: false, reason: `${NOT_SOLVED} check it once more.` } : { passed: true };
      };
      const provider = scriptedModel(VERIFIED, (request, call) => {
        if (sentBack(request)) return { content: "" };
        return resultsOf(request, "file_write") < 1 ? calls("file_write", PARTS.slice(0, 1), `w${call}`) : { content: "Draft answer." };
      });
      const result = await run(profileOf(), provider, { ...task, completionCheck: check });
      expect(inputs.map((input) => input.answer)).toStrictEqual(["Draft answer.", ""]);
      expect(result.status, result.error).toBe("completed");
      expect(result.output).toBe("Draft answer.");
      expect(result.toolCalls).toBe(1);
      expect(unsolved(workdir)).toHaveLength(PARTS.length - 1);
    }, 60_000);

    it("(b4) the repair run calls a tool, then its final reply is empty: the transcript keeps the check's message and the repair run's turn", async () => {
      const { task } = partsTask("repair-turn-kept");
      let checks = 0;
      const check = async (): Promise<AgentTaskCompletionVerdict> => {
        checks += 1;
        return checks === 1 ? { passed: false, reason: `${NOT_SOLVED} check it once more.` } : { passed: true };
      };
      const provider = scriptedModel(VERIFIED, (request, call) => {
        if (sentBack(request)) return resultsOf(request, "file_read") < 1 ? calls("file_read", PARTS.slice(0, 1), "repair") : { content: "" };
        return resultsOf(request, "file_write") < 1 ? calls("file_write", PARTS.slice(0, 1), `w${call}`) : { content: "Draft answer." };
      });
      const result = await run(profileOf(), provider, { ...task, completionCheck: check });
      const messages = (result.transcriptRef as { readonly messages: readonly ModelRequest["messages"][number][] }).messages;
      expect(result.status, result.error).toBe("completed");
      expect(result.output).toBe("Draft answer.");
      expect(result.toolCalls).toBe(2);
      expect({
        checkMessage: messages.some((message) => message.role === "user" && textOf(message).startsWith("[TASK-CHECK]")),
        repairCall: messages.some((message) => message.role === "assistant" && (message.toolCalls ?? []).some((toolCall) => toolCall.id === "repair-file_read-0")),
        repairResult: messages.some((message) => message.role === "tool" && message.name === "file_read"),
        firstAnswer: messages.some((message) => message.role === "assistant" && textOf(message) === "Draft answer.")
      }).toStrictEqual({ checkMessage: true, repairCall: true, repairResult: true, firstAnswer: true });
    }, 60_000);

    it("(c) the agent reads all ten files in one reply and writes none, also after the check's reason: the run ends failed", async () => {
      const { workdir, task } = partsTask("ten-read-none-written");
      const check = partsCheck(workdir);
      const provider = scriptedModel(VERIFIED, (request, call) =>
        resultsOf(request, "file_read") < PARTS.length ? calls("file_read", PARTS, `r${call}`) : { content: "Done: all ten parts are solved." });
      const result = await run(profileOf(), provider, { ...task, completionCheck: check.check });
      expect(unsolved(workdir)).toStrictEqual(PARTS);
      expect(check.results).toHaveLength(2);
      expect(check.results.every((entry) => !entry.passed)).toBe(true);
      expect(check.inputs[0]).toMatchObject({ answer: "Done: all ten parts are solved.", workdir });
      expect(result.status).toBe("failed");
      expect(result.output).toBe("Done: all ten parts are solved.");
      expect(result.error).toContain(`${NOT_SOLVED} ${PARTS.join(", ")}.`);
      expect(result.taskCheck).toStrictEqual({ status: "failed", checks: 2, repairs: 1, reason: `${NOT_SOLVED} ${PARTS.join(", ")}.` });
    }, 60_000);

    it("(c2) the same task, where the agent writes all ten files once it has the check's reason: the run completes", async () => {
      const { workdir, task } = partsTask("ten-read-written-after-reason");
      const check = partsCheck(workdir);
      const provider = scriptedModel(VERIFIED, (request, call) => {
        if (resultsOf(request, "file_read") < PARTS.length) return calls("file_read", PARTS, `r${call}`);
        if (!sentBack(request)) return { content: "Done: all ten parts are solved." };
        return resultsOf(request, "file_write") < PARTS.length
          ? calls("file_write", PARTS, `w${call}`)
          : { content: "Final answer: all ten parts are solved (after the check)." };
      });
      const result = await run(profileOf(), provider, { ...task, completionCheck: check.check });
      expect(check.results).toStrictEqual([{ passed: false, reason: `${NOT_SOLVED} ${PARTS.join(", ")}.` }, { passed: true }]);
      expect(unsolved(workdir)).toStrictEqual([]);
      for (const part of PARTS) expect(readFileSync(join(workdir, part), "utf8")).toBe(solved(part));
      expect(result.status, result.error).toBe("completed");
      expect(result.output).toBe("Final answer: all ten parts are solved (after the check).");
    }, 60_000);

    it("(d) a check that throws has not passed: the agent is sent back once and the run fails with what it threw", async () => {
      const { task } = partsTask("check-throws");
      let checks = 0;
      const check = async (): Promise<AgentTaskCompletionVerdict> => {
        checks += 1;
        throw new Error("the grader script is missing");
      };
      const provider = scriptedModel(VERIFIED, () => ({ content: "Answer: done." }));
      const result = await run(profileOf(), provider, { ...task, completionCheck: check });
      expect(checks).toBe(2);
      expect(result.status).toBe("failed");
      expect(result.output).toBe("Answer: done.");
      expect(result.error).toContain("the check threw: the grader script is missing");
      expect(result.taskCheck).toMatchObject({ status: "failed", checks: 2, repairs: 1 });
    }, 60_000);
  });
}

describe("createHarnessAgent with fullProfile: a passing task check over the model skeptic's refutation", () => {
  it("(e) a check that passes completes the run although the skeptic refuted the answer; the refuted receipt stays", async () => {
    const inputs: AgentTaskCompletionCheckContext[] = [];
    const check = async (input: AgentTaskCompletionCheckContext): Promise<AgentTaskCompletionVerdict> => {
      inputs.push(input);
      return { passed: true };
    };
    const provider = scriptedModel(REFUTED, () => ({ content: "Answer: the parts are solved." }));
    const result = await run(asBridgeSetsIt(fullProfile()), provider, { taskId: "refuted-check-passes", goal: GOAL, completionCheck: check });
    expect(inputs).toHaveLength(1);
    expect(result.status, result.error).toBe("completed");
    expect(result.output).toContain("Answer: the parts are solved.");
    expect(result.verification).toMatchObject({ status: "refuted", refutation: FLAW });
    expect(result.taskCheck).toStrictEqual({ status: "passed", checks: 1, repairs: 0 });
  }, 60_000);

  it("(e-control) with no check, the refuted answer completes as before, and the result has no taskCheck", async () => {
    const provider = scriptedModel(REFUTED, () => ({ content: "Answer: the parts are solved." }));
    const result = await run(asBridgeSetsIt(fullProfile()), provider, { taskId: "refuted-unchecked", goal: GOAL });
    expect(result.status).toBe("completed");
    expect(result.verification).toMatchObject({ status: "refuted" });
    expect(result.taskCheck).toBeUndefined();
  }, 60_000);
});

describe("createHarnessAgent with an executed-spec profile that abstains when no isolated verifier is offered", () => {
  it("(f1) with no isolated verifier attempt, a failing check still sends the agent back once", async () => {
    const alpha = alphaParityProfile();
    const profile: HarnessProfile = {
      ...alpha,
      id: "synthetic-executed-spec",
      organs: { ...alpha.organs, adversarialVerify: { mode: "executed_spec", maxRetries: 3, onError: "block", isolationUnavailable: "abstain" } }
    };
    const inputs: AgentTaskCompletionCheckContext[] = [];
    const check = async (input: AgentTaskCompletionCheckContext): Promise<AgentTaskCompletionVerdict> => {
      inputs.push(input);
      return input.answer.includes("Done.") ? { passed: true } : { passed: false, reason: `${NOT_SOLVED} the task is not done.` };
    };
    const provider = scriptedModel(VERIFIED, (request) => ({ content: sentBack(request) ? "Done." : "Draft." }));
    const result = await createHarnessAgent({ profile, provider, workdirRoot: scratch(), sandboxKind: "local" })
      .runTask({ taskId: "executed-spec-abstain", goal: GOAL, completionCheck: check });
    expect(inputs.map((input) => input.answer)).toStrictEqual(["Draft.", "Done."]);
    expect(result.status, result.error).toBe("completed");
    expect(result.output).toBe("Done.");
  }, 60_000);
});

describe("what a person reads when a single agent's task check still fails", () => {
  it("(u1) status failed, failureCode task_check_failed, and one sentence with the check's reason and the next step", async () => {
    const reason = "The report names no owner for the second milestone";
    const check = async (): Promise<AgentTaskCompletionVerdict> => ({ passed: false, reason });
    const provider = scriptedModel(VERIFIED, () => ({ content: "Answer: the plan is written." }));
    const result = await run(asBridgeSetsIt(leanProfile()), provider, { taskId: "user-visible-single", goal: GOAL, completionCheck: check });
    expect(result.status).toBe("failed");
    expect(result.failureCode).toBe("task_check_failed");
    expect(result.output).toBe("Answer: the plan is written.");
    expect(result.error).toBe(
      "The task's completion check did not pass after the agent was sent back once with its reason: " +
        "The report names no owner for the second milestone. " +
        "The answer is kept in output; fix what the check reports, then run the task again."
    );
    const record: AttemptRecord = {
      runId: "synthetic-run", benchId: "synthetic-bench", category: "smoke", taskId: result.taskId, trialIndex: 0,
      profileId: "lean", model: "single-agent-task-check", goal: GOAL, result,
      score: { pass: false, grader: "synthetic-grader", ...(result.error !== undefined ? { reason: result.error } : {}) }
    };
    const filed = classifyAttempt(record);
    expect(filed?.category).not.toBe("env_error");
    expect(filed?.excluded).toBe(false);
  }, 60_000);
});

describe("createHarnessAgent: a repair run that throws keeps the first run's answer", () => {
  it("(g1) the repair run's model call throws: output keeps the first answer, the run fails, taskCheck records the repair", async () => {
    const reason = `${NOT_SOLVED} the summary is missing.`;
    const check = async (): Promise<AgentTaskCompletionVerdict> => ({ passed: false, reason });
    const provider = scriptedModel(VERIFIED, (request) => {
      if (sentBack(request)) throw new Error("the model service went away");
      return { content: "Draft answer." };
    });
    const result = await run(asBridgeSetsIt(leanProfile()), provider, { taskId: "repair-throws", goal: GOAL, completionCheck: check });
    expect(result.status).toBe("failed");
    expect(result.output).toBe("Draft answer.");
    expect(result.error).toBeDefined();
    expect(result.taskCheck).toStrictEqual({ status: "failed", checks: 1, repairs: 1, reason });
  }, 60_000);
});

describe("what a person reads when a check fails with no reason, and how the bench's failure report files a refuted run", () => {
  it("(u1b) a check that fails with no reason: the sentence says so, and gives the next step", async () => {
    const check = async (): Promise<AgentTaskCompletionVerdict> => ({ passed: false });
    const provider = scriptedModel(VERIFIED, () => ({ content: "Answer: the plan is written." }));
    const result = await run(asBridgeSetsIt(leanProfile()), provider, { taskId: "user-visible-no-reason", goal: GOAL, completionCheck: check });
    expect(result.status).toBe("failed");
    expect(result.failureCode).toBe("task_check_failed");
    expect(result.error).toBe(
      "The task's completion check did not pass after the agent was sent back once, and it gave no reason. " +
        "The answer is kept in output; fix what the check reports, then run the task again."
    );
  }, 60_000);

  /** A failed attempt record around a synthetic result, as attempts.jsonl holds one. */
  const attempt = (result: Partial<AgentTaskResult>): AttemptRecord => ({
    runId: "synthetic-run", benchId: "synthetic-bench", category: "smoke", taskId: "synthetic-task", trialIndex: 0,
    profileId: "lean", model: "single-agent-task-check", goal: GOAL,
    result: {
      taskId: "synthetic-task", status: "failed", output: "Answer.", turns: 4, toolCalls: 3, toolsUsed: ["file_read"], toolFailures: 0,
      artifacts: [], startedAtMs: 0, endedAtMs: 1, ...result
    },
    score: { pass: false, grader: "synthetic-grader", reason: "graded fail" }
  });
  const workdirReason = "The task's completion check did not pass after the agent was sent back once with its reason: " +
    "report.md is missing from the workdir. The answer is kept in output; fix what the check reports, then run the task again.";

  it("(u3) a refuted run whose check reason names the workdir is filed as wrong_answer, not env_error", () => {
    const filed = classifyAttempt(attempt({ error: workdirReason, failureCode: "task_check_failed" }));
    expect({ category: filed?.category, excluded: filed?.excluded }).toStrictEqual({ category: "wrong_answer", excluded: false });
  });

  it("(u3b) the same refuted run with no tool calls in two turns is filed as gave_up_early, not env_error", () => {
    const filed = classifyAttempt(attempt({ error: workdirReason, failureCode: "task_check_failed", turns: 2, toolCalls: 0, toolsUsed: [] }));
    expect({ category: filed?.category, excluded: filed?.excluded }).toStrictEqual({ category: "gave_up_early", excluded: false });
  });

  it("(u3-control) the same error text with no task-check failure code stays env_error", () => {
    const filed = classifyAttempt(attempt({ error: workdirReason }));
    expect({ category: filed?.category, excluded: filed?.excluded }).toStrictEqual({ category: "env_error", excluded: true });
  });
});
