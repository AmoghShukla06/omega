/**
 * What counts as a member that could not act, and as a provider refusal (member-output-check.ts). The cases are the
 * answers a real swarm run returned when its members had no tool to read the files the goal named, the answers a
 * member gives when it did its part (including the reviewed findings a fixed list of nouns kept flagging), and the
 * errors providers return.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  societyGoalNeedsWorkspace,
  societyMemberOutputConcern,
  societyProviderRefusal,
} from "./member-output-check.js";

describe("societyMemberOutputConcern", () => {
  it("flags an empty result: nothing, [], {}, null, a fenced or nested empty object", () => {
    for (const output of [
      "",
      "   ",
      "[]",
      "{}",
      "null",
      '{"findings":[]}',
      '```json\n{"findings": [], "notes": {}}\n```',
      '{"issues":[],"summary":""}',
    ]) {
      expect(societyMemberOutputConcern(output, 0), JSON.stringify(output)).toMatch(
        /^returned an empty result and no explanation/u,
      );
    }
  });

  it("flags a member that says it had no access to the files, the repository or the tools, on a goal that needs them", () => {
    for (const output of [
      "Status: not audited. None of the 17 files in scope were read.",
      "I could not read any of the files in packages/cli/src/shares because no file tool was available.",
      "No file-read, search or shell tool was available, so the list below is empty.",
      "I don't have access to the repository, so I cannot review it.",
      "We were unable to open the source directory you named.",
      // The wording other runs of the same swarm used.
      '{"status":"not_audited","findings":[]}',
      "I had no way to open any of the eight files.",
      "I had no tool to read, search or run shell commands in this session.",
      "No findings, because none of the 12 files could be read.",
      "I did not read the files in packages/cli: no tool was available.",
      "I cannot access the file you named.",
      "I am unable to read the file.",
      "I don't have any file tools in this session.",
      "I do not have file access here.",
      "I couldn\u2019t read the files.",
      "I can't  open   the source files.",
    ]) {
      expect(societyMemberOutputConcern(output, 0, true), output).toMatch(
        /^said it could not do its part: "/u,
      );
    }
  });

  it("never reads a member's words as unable to act on a goal that does not need the workspace", () => {
    for (const output of [
      "I don't have access to the repository, so I cannot review it.",
      "I could not read any of the files: no file tool was available.",
      "Status: not audited.",
    ]) {
      expect(societyMemberOutputConcern(output, 0, false), output).toBeUndefined();
      expect(societyMemberOutputConcern(output, 0), output).toBeUndefined();
    }
    expect(societyMemberOutputConcern('{"findings":[]}', 0, false)).toMatch(
      /^returned an empty result/u,
    );
  });

  it("does not flag a member that did its part, or one that used a tool, whatever it concluded", () => {
    for (const output of [
      "No bugs found in alpha.ts: every branch checks its input.",
      '{"findings":[{"file":"a.ts","line":3,"issue":"unchecked index"}]}',
      "The function cannot access the network when the sandbox is on; that is by design.",
      "Users cannot read files outside their workspace, as the docs say.",
      "Status: done. The review found two bugs in a.ts.",
      "The code review process did not change; it still runs on every pull request.",
      "0",
      // Findings given without a tool call. Seeing, reviewing, inspecting: what the member found, not what it could not do.
      "I did not see any problems in the code: the add function returns a + b, which is correct.",
      "We didn't find a bug in the code; sub returns a - b.",
      "I didn't review the test files, only the source code given in the goal: add is correct.",
      "I did not inspect the code further: both functions are one line and correct.",
      "I did not access any external files; based on the code in the goal, both functions are correct.",
      "The review did not run into any problems: the code is correct.",
      "I cannot see any problems in the code: the add function returns a + b, which is correct.",
      "I can't see any issues with this code; add returns a + b and sub returns a - b.",
      "I couldn't see any bugs in the code: both functions are correct.",
      "I can't see anything wrong with the code.",
      "We can't see a bug in this code.",
      "I could not see any defect in the source.",
      "I cannot see why this code would fail.",
      "We can't see any obvious security issues in the source.",
      "I cannot see how this code could fail: add returns a + b and sub returns a - b.",
      "I can't see any reason this code would fail: both are one-liners.",
      "I cannot see anything that would break in this code: both functions are one line and correct.",
      "I can't see any edge cases the code misses: both functions are correct.",
      "I can't see any race conditions in the code.",
      "I can't see any memory leaks in the code.",
      "I can't see any null-pointer dereferences or type mismatches in the code.",
      "I can't see anything that needs fixing in the code.",
      "I can't see anything else wrong with the code.",
      "Honestly, I can't see a single thing wrong with this code.",
      "I cannot see any room for improvement in this code.",
      "I cannot see any obvious potential security vulnerabilities in the code.",
      "I can't see this code failing anywhere.",
      "I cannot see the code having any problem.",
      "I can't read this code as anything but correct: add returns a + b.",
      "I don't have any concerns about the files: each checks its input.",
    ]) {
      // On a goal that names files (the strictest case) and on one that does not.
      expect(societyMemberOutputConcern(output, 0, true), output).toBeUndefined();
      expect(societyMemberOutputConcern(output, 0, false), output).toBeUndefined();
    }
    // A real answer that mentions, further on, something it has no access to is still the work its part asked for.
    const hedged = `Reviewed the retry loop in model-retry.ts: it resends only replay-safe requests. ${"Each branch checks the dispatch state first. ".repeat(8)}I don't have access to the repository's CI logs, so the rate of resends is not measured here.`;
    expect(societyMemberOutputConcern(hedged, 0, true)).toBeUndefined();
    expect(
      societyMemberOutputConcern("I don't have access to production metrics.", 0, true),
    ).toBeUndefined();
    expect(societyMemberOutputConcern('{"findings":[]}', 3, true)).toBeUndefined();
    expect(
      societyMemberOutputConcern("I could not read the file b.ts: it does not exist.", 1, true),
    ).toBeUndefined();
  });
});

describe("societyGoalNeedsWorkspace", () => {
  let root: string;
  beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), "omega-goal-workspace-"));
    await mkdir(path.join(root, "src", "parts"), { recursive: true });
    await writeFile(path.join(root, "src", "alpha.ts"), "export const alpha = 1;\n");
  });
  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("is true for a goal naming a file or directory that exists, or asking to read, scan, search, open, inspect or audit the repository", () => {
    for (const goal of [
      "Audit src/alpha.ts for bugs.",
      "Review `src/alpha.ts`, then summarise it.",
      "List the exports under src/parts/",
      "Audit alpha.ts in ./src/alpha.ts",
      "Search the repository for unused exports.",
      "Read the repo and list its exports.",
      "Scan our entire codebase for TODOs.",
      "Inspect all the files in the working directory.",
      "Fix the parser. Then search the codebase for the same bug.",
      "Please open the workspace and audit the source tree.",
      "  Can you audit the repository for dead code?",
      "I want you to scan the codebase.",
      "Task: audit the repo",
      "List what is unused.\n\nSearch the files in our repo, then report.",
      "1) Read through the source tree\n2) Report",
      "Steps:\n- read the repo\n- list its exports",
    ]) {
      expect(societyGoalNeedsWorkspace(goal, root), goal).toBe(true);
    }
  });

  it("is false for a goal that carries its own input, or names files that are not there or outside the workspace", () => {
    for (const goal of [
      "Review these two functions for bugs: function add(a,b){return a+b} and function sub(a,b){return a-b}",
      "Is this correct? const n = items.length / 2; console.log(total/count);",
      "Audit missing.ts and lib/missing.ts.",
      "Read ../outside.ts and /etc/hosts.",
      "Explain how a hash map works.",
    ]) {
      expect(societyGoalNeedsWorkspace(goal, root), goal).toBe(false);
    }
  });

  it("is false for a goal that only mentions the repository or the workspace, with its code given inline", () => {
    const code = "function add(a,b){return a+b}";
    const goals = [
      `This snippet is from our repo: ${code}. Is it correct?`,
      `Our workspace has this helper: ${code}. Is it correct?`,
      `In our codebase we have: ${code}`,
      `Our repo audit script does this: ${code}`,
      `No need to read the repo: ${code}`,
      `Don't scan the workspace; the code is here: ${code}`,
      `You don't need to read the repo, here is the code: ${code}`,
      `We audit the repository weekly. Is this correct: ${code}`,
      `We clone and scan the repository nightly. Is this correct: ${code}`,
      `Our bot will clone it, then read the repo: ${code}`,
      `Our CI does this: scan the repo, then call add. ${code}`,
      `Is this helper, used to open and inspect the workspace, correct? ${code}`,
      `Our CI has to clone and\nscan the repo nightly: ${code}`,
      `Audit this repo helper: ${code}`,
      `Read this workspace snippet: ${code}`,
      `Inspect our repo's helper: ${code}`,
      `Audit repo.ts, given here: ${code}`,
      `Read these files: ${code}`,
      `Inspect all the files in this diff: ${code}`,
      `Is this correct?\n/**\n * Sums. Scan the repo for callers.\n */\n${code}`,
      `Is this correct?\n\`\`\`js\n${code}\n\nRead the workspace.\n\`\`\``,
      `Is this correct? ${code} // Adds. Read the repo for more.`,
      "How do I read files in Node?",
      `List the files this diff touches: ${code}`,
      ...[
        "repository",
        "repo",
        "workspace",
        "codebase",
        "code base",
        "working directory",
        "source tree",
      ].map((noun) => `The ${noun} has this: ${code}. Is it correct?`),
    ];
    for (const goal of goals) expect(societyGoalNeedsWorkspace(goal, root), goal).toBe(false);
  });
});

describe("societyProviderRefusal", () => {
  it("reads a content refusal, even inside a 500, as a refusal", () => {
    const refusal = new Error(
      'Model provider model-x failed: 500 {"error":{"message":"refusal (cyber): safeguards flagged this message"}}',
    );
    expect(societyProviderRefusal(refusal)).toMatch(
      /^Model provider model-x failed: 500 .*refusal/u,
    );
    expect(societyProviderRefusal(new Error("finish_reason content_filter"))).toBeDefined();
    expect(
      societyProviderRefusal(
        Object.assign(new Error("Model m from provider p refused the response (refusal)."), {
          code: "OMEGA_MODEL_REFUSAL",
        }),
      ),
    ).toBeDefined();
    expect(
      societyProviderRefusal(new Error(`Model provider p failed: 500 refusal ${"x".repeat(400)}`))!
        .length,
    ).toBeLessThanOrEqual(160);
  });

  it("does not read Omega's own errors that use the word as a refusal", () => {
    expect(
      societyProviderRefusal(new Error("the credential-admission refusal stopped this member")),
    ).toBeUndefined();
    expect(
      societyProviderRefusal(new Error("member failed: approval refusal for shell")),
    ).toBeUndefined();
  });

  it("leaves every other error to the retry rules: a 500, a timeout, a rate limit", () => {
    for (const error of [
      new Error("Model provider x failed: 500 internal error"),
      new Error("request timed out"),
      new Error("429 Too Many Requests"),
      "socket hang up",
      undefined,
    ]) {
      expect(societyProviderRefusal(error), String(error)).toBeUndefined();
    }
  });
});
