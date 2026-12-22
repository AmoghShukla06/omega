/**
 * `omega society run --route elastic` reports what its members did, not that they finished. A real swarm run exited 0
 * with `deliverable: true` while every member had answered that it could not read the files the goal named, or had
 * returned a bare `{"findings":[]}`; and a provider's content refusal, sent as an HTTP 500, was run again for 3 rounds.
 *
 * - No member could act: the run is not delivered (exit 1), says why, and each such member is not "ok".
 * - Some members could not act: not delivered either (exit 1), naming the parts not covered; the finished work is printed.
 * - A short, real answer from a member that used no tool is still delivered.
 * - A refused member is not run again: the run stops after the first round, naming the refusal.
 *
 * The model is scripted and never calls a tool.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ModelProvider, ModelRequest, ModelResponse } from "@omega/core";
import { societyCommand, type SocietyCommandIo } from "./society-command.js";
import type { SocietyModelResolution } from "./society-run-command.js";

const DECOMPOSE_PROMPT = "Return the JSON array of independent sub-tasks";
const MEMBER_PROMPT = "Assigned independent sub-task:";
const PARTS = ["Audit alpha.ts", "Audit beta.ts", "Audit gamma.ts"];
const REFUSAL =
  'Model provider scripted-model failed: 500 {"error":{"message":"refusal (cyber): safeguards flagged this message"}}';

let workspace: string;
beforeAll(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "omega-society-honest-"));
  // The files the goal names exist, so the goal needs the workspace and a member's "no access" is read.
  for (const file of ["alpha.ts", "beta.ts", "gamma.ts"])
    await writeFile(path.join(workspace, file), "export const value = 1;\n");
  // The members' tool runtime is imported on the first elastic run; load it once, outside any test's time limit.
  await import("./society/member-copies-runtime.js");
}, 120_000);
afterAll(async () => {
  await rm(workspace, { recursive: true, force: true });
});

function textOf(request: ModelRequest): string {
  return request.messages
    .map((message) =>
      typeof message.content === "string" ? message.content : JSON.stringify(message.content),
    )
    .join("\n");
}

/** Splits the goal into PARTS and answers member `i` with `member(i)` (thrown when it is an Error). */
function scripted(member: (part: string) => string | Error, parts: readonly string[] = PARTS) {
  let memberCalls = 0;
  const provider: ModelProvider = {
    id: "scripted-model",
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      const prompt = textOf(request);
      const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
      if (prompt.includes(DECOMPOSE_PROMPT)) return { content: JSON.stringify(parts), usage };
      if (prompt.includes(MEMBER_PROMPT)) {
        memberCalls += 1;
        const part = parts.find((p) => prompt.includes(`${MEMBER_PROMPT}\n${p}`)) ?? "";
        const answer = member(part);
        if (answer instanceof Error) throw answer;
        return { content: answer, usage };
      }
      return { content: `Joined: ${prompt.slice(prompt.indexOf("parallel parts"))}`, usage };
    },
  };
  return {
    calls: () => memberCalls,
    resolveModel: async (): Promise<SocietyModelResolution> => ({ ok: true, provider }),
  };
}

interface Report {
  deliverable: boolean;
  terminatedBy: string | null;
  result: string;
  members: Array<{ id: string; status: string; reason?: string }>;
}

const FILE_GOAL = "Audit alpha.ts, beta.ts and gamma.ts";
/** The goal the review reproduced with: code given inline, so the members need no workspace. */
const INLINE_GOAL =
  "Review these two functions for bugs: function add(a,b){return a+b} and function sub(a,b){return a-b}";
/** Findings a member gives without a tool call, worded outside any fixed list of defect nouns. */
const FINDINGS = [
  "I cannot see how this code could fail: add returns a + b and sub returns a - b.",
  "I can't see any reason this code would fail: both are one-liners.",
  "I cannot see anything that would break in this code: both functions are one line and correct.",
  "I can't see any edge cases the code misses: both functions are correct.",
  "I can't see any race conditions or memory leaks in the code.",
];

async function run(model: ReturnType<typeof scripted>, goal = FILE_GOAL) {
  let out = "";
  let err = "";
  const io: SocietyCommandIo = {
    stdout: {
      write: (chunk: string) => {
        out += chunk;
        return true;
      },
    },
    stderr: {
      write: (chunk: string) => {
        err += chunk;
        return true;
      },
    },
    env: { HOME: workspace, OMEGA_HOME: path.join(workspace, ".omega-home") },
    workspaceRoot: workspace,
    isTty: false,
    resolveModel: model.resolveModel,
  };
  const code = await societyCommand(
    ["run", "--goal", goal, "--route", "elastic", "--max-agents", "8", "--json"],
    io,
  );
  return { code, err, report: JSON.parse(out) as Report };
}

describe("omega society run --route elastic reports what its members did", () => {
  it("no member could act (no access, empty result): not delivered, exit 1, with the reason, and no member is ok", async () => {
    const model = scripted((part) =>
      part === PARTS[0]
        ? '{"findings":[]}'
        : "Status: not audited. I could not read the files in scope: no file tool was available.",
    );
    const { code, err, report } = await run(model);
    expect(code, err).toBe(1);
    expect(report.deliverable).toBe(false);
    expect(report.terminatedBy).toMatch(/no member could do its part/u);
    expect(report.members).toHaveLength(3);
    for (const member of report.members) {
      expect(member.status, member.id).toBe("failed");
      expect(member.reason, member.id).toMatch(
        /could not do its part: (returned an empty result|said it could not do its part)/u,
      );
    }
  });

  it("some members could not act: not delivered, exit 1, naming the parts not covered, with the finished work kept", async () => {
    const model = scripted((part) =>
      part === PARTS[0]
        ? `${part}: the parser checks every index before use.`
        : part === PARTS[1]
          ? '{"findings":[]}'
          : "I don't have access to the files in the workspace.",
    );
    const { code, err, report } = await run(model);
    expect(code, err).toBe(1);
    expect(report.deliverable).toBe(false);
    expect(report.terminatedBy).toMatch(
      /^2 of 3 members could not do their part, so these parts are not covered: u1 "Audit beta\.ts" returned an empty result and no explanation .*; u2 "Audit gamma\.ts" said it could not do its part: "I don't have access to the files"$/u,
    );
    expect(report.members.map((member) => member.status)).toEqual(["ok", "failed", "failed"]);
    // The joined answer of the round is printed, and no member runs again.
    expect(report.result).toMatch(/^Joined: /u);
    expect(report.result).toContain("Audit alpha.ts: the parser checks every index before use.");
    expect(model.calls()).toBe(3);
  });

  it("a member that failed and then did its part does not hide one that could not act", async () => {
    let failures = 0;
    const model = scripted((part) => {
      if (part === PARTS[1]) return '{"findings":[]}';
      if (part === PARTS[2] && failures++ === 0) return new Error("connection reset");
      return `${part}: no bugs found.`;
    });
    const { code, err, report } = await run(model);
    expect(code, err).toBe(1);
    expect(report.deliverable).toBe(false);
    expect(report.terminatedBy).toMatch(
      /^1 of 3 members could not .* not covered: u1 "Audit beta/u,
    );
    expect(report.members.map((member) => member.status)).toEqual(["ok", "failed", "ok"]);
  });

  it("a run stopped by a failing member also names the part of the member that could not act", async () => {
    const model = scripted((part) =>
      part === PARTS[1]
        ? '{"findings":[]}'
        : part === PARTS[2]
          ? new Error("connection reset")
          : `${part}: no bugs found.`,
    );
    const { code, err, report } = await run(model);
    expect(code, err).toBe(1);
    expect(report.terminatedBy).toMatch(/\(missing units: u2\).*; 1 of 3 members could not/u);
    expect(report.terminatedBy).toContain('u1 "Audit beta.ts" returned an empty result');
  });

  it("a part's own words do not change why the run says it stopped", async () => {
    const parts = ["Audit alpha.ts", "Audit the wall-clock deadline in src/_a._b.ts"];
    const model = scripted((part) => (part === parts[1] ? "[]" : `${part}: no bugs found.`), parts);
    const { code, err, report } = await run(model);
    expect(code, err).toBe(1);
    expect(report.terminatedBy).toMatch(
      /^1 of 2 members could not .*: u1 "Audit the wall-clock deadline in src\/_a\._b\.ts" returned an empty result and no explanation \("\[\]"\)$/u,
    );
  });

  it("short, real answers from members that used no tool are delivered", async () => {
    const { code, err, report } = await run(scripted((part) => `${part}: no bugs found.`));
    expect(code, err).toBe(0);
    expect(report).toMatchObject({ deliverable: true, terminatedBy: null });
    expect(report.result).not.toContain("could not do their part");
  });

  it("members that found no problem without a tool call are delivered, not read as unable to act", async () => {
    const model = scripted(
      (part) =>
        `${part}: I did not see any problems in the code: every index is checked before use.`,
    );
    const { code, err, report } = await run(model);
    expect(code, err).toBe(0);
    expect(report).toMatchObject({ deliverable: true, terminatedBy: null });
    expect(report.members.map((member) => member.status)).toEqual(["ok", "ok", "ok"]);
  });

  it("members that cannot see a problem in the code are delivered: that is a finding, not an inability", async () => {
    for (const answer of [
      "I cannot see any problems in the code: every index is checked before use.",
      "I can't see any issues with this code; every index is checked before use.",
      "I couldn't see any bugs in the code: every index is checked before use.",
    ]) {
      const { code, err, report } = await run(scripted(() => answer));
      expect(code, `${answer}\n${err}`).toBe(0);
      expect(report, answer).toMatchObject({ deliverable: true, terminatedBy: null });
      expect(report.members.map((member) => member.status)).toEqual(["ok", "ok", "ok"]);
    }
  });

  it("members that say they have no access to the files the goal names, or asks to audit, are not delivered", async () => {
    for (const goal of [FILE_GOAL, "Audit the repository for bugs."]) {
      const { code, err, report } = await run(
        scripted(() => "I don't have access to the files in the workspace."),
        goal,
      );
      expect(code, `${goal}\n${err}`).toBe(1);
      expect(report.deliverable, goal).toBe(false);
      expect(report.members.map((member) => member.status)).toEqual(["failed", "failed", "failed"]);
    }
  });

  it("findings given without a tool call are delivered, on a goal with inline code and on one naming files", async () => {
    for (const goal of [INLINE_GOAL, FILE_GOAL]) {
      for (const answer of FINDINGS) {
        const { code, err, report } = await run(
          scripted(() => answer),
          goal,
        );
        expect(code, `${goal}\n${answer}\n${err}`).toBe(0);
        expect(report, answer).toMatchObject({ deliverable: true, terminatedBy: null });
        expect(
          report.members.every((member) => member.status === "ok"),
          answer,
        ).toBe(true);
      }
    }
  }, 120_000);

  it("on a goal that needs no workspace, a member's own words are never read as unable to act", async () => {
    const snippet = "function add(a,b){return a+b}";
    const repoGoal = `This snippet is from our repo: ${snippet}. Is it correct?`;
    for (const [goal, answer] of [
      [
        INLINE_GOAL,
        "I don't have access to the repository, so this is from the code in the goal: add is correct.",
      ],
      [
        repoGoal,
        "I don't have access to the repository, so this is from the code in the goal: add is correct.",
      ],
      [repoGoal, "I don't have access to the repo, but the snippet you pasted is correct"],
      [repoGoal, "I cannot read the codebase's intent from this snippet alone, but add is correct"],
      [
        `Our workspace has this helper: ${snippet}. Is it correct?`,
        "I can't access the workspace, but the helper shown is correct",
      ],
      [
        `Audit this repo helper: ${snippet}`,
        "I don't have access to the repo, but the helper shown is correct",
      ],
    ] as const) {
      const { code, err, report } = await run(
        scripted(() => answer),
        goal,
      );
      expect(code, `${goal}\n${answer}\n${err}`).toBe(0);
      expect(report, answer).toMatchObject({ deliverable: true, terminatedBy: null });
      expect(report.members.map((member) => member.status)).toEqual(["ok", "ok", "ok"]);
    }
  }, 120_000);

  it("a provider's content refusal, sent as a 500, is not run again: one round, stopped, naming the refusal", async () => {
    const model = scripted((part) =>
      part === PARTS[2] ? new Error(REFUSAL) : `${part}: no bugs found.`,
    );
    const { code, err, report } = await run(model);
    expect(code, err).toBe(1);
    expect(report.deliverable).toBe(false);
    expect(report.terminatedBy).toMatch(
      /the provider refused the content of 1 member unit \(u2\)/u,
    );
    // Three members in one round; before, the refused unit ran again each round until three rounds had failed.
    expect(model.calls()).toBe(3);
    expect(report.members.find((member) => member.status === "failed")?.reason).toMatch(
      /the provider refused its content \(not retried\)/u,
    );
    // The members that did their part are kept in the partial result.
    expect(report.result).toContain("Audit alpha.ts: no bugs found.");
  });
});
