/**
 * What counts as a member that could not act, and as a provider refusal (member-output-check.ts). The cases are the
 * answers a real swarm run returned when its members had no tool to read the files the goal named, the answers a
 * member gives when it did its part, and the errors providers return.
 */
import { describe, expect, it } from "vitest";
import { societyMemberOutputConcern, societyProviderRefusal } from "./member-output-check.js";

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

  it("flags a member that says it could not read or access what its part needed", () => {
    for (const output of [
      "Status: not audited. None of the 17 files in scope were read.",
      "I could not read any of the files in packages/cli/src/shares because no file tool was available.",
      "No file-read, search or shell tool was available, so the list below is empty.",
      "I don't have access to the repository, so I cannot review it.",
      "We were unable to open the source directory you named.",
      // The wording other runs of the same swarm used.
      '{"status":"not_audited","findings":[]}',
      "No audit was performed. I had no way to open any of the eight files.",
      "I had no tool to read, search or run shell commands in this session.",
      "Audit result: not performed.",
      "The audit did not run: there was nothing to read the code with.",
      "Status: not completed.",
      "No findings, because none of the 12 files could be read.",
      "I did not read the files in packages/cli: no tool was available.",
      "I could not see the code you named.",
      "I cannot see any of the files you listed.",
      "We could not view the source directory.",
      // "Cannot see" followed by what the member had no access to, not by what it found.
      "I cannot see any files in the workspace.",
      "I can't see any code to review.",
      "I am unable to view any source files.",
      "I can't see a repository or any files here.",
      "I can't see anything in the workspace.",
      "I cannot see what files you mean.",
    ]) {
      expect(societyMemberOutputConcern(output, 0), output).toMatch(
        /^said it could not do its part: "/u,
      );
    }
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
      // A finding given without a tool call: "did not" with a seeing verb is what the member found, not what it could not do.
      "I did not see any problems in the code: the add function returns a + b, which is correct.",
      "We didn't find a bug in the code; sub returns a - b.",
      "I didn't review the test files, only the source code given in the goal: add is correct.",
      "I did not inspect the code further: both functions are one line and correct.",
      // "Cannot see" followed by what the member found (or did not find) is a finding as well.
      "I cannot see any problems in the code: the add function returns a + b, which is correct.",
      "I can't see any issues with this code; add returns a + b and sub returns a - b.",
      "I couldn't see any bugs in the code: both functions are correct.",
      "I can't see anything wrong with the code.",
      "We can't see a bug in this code.",
      "I could not see any defect in the source.",
      "I cannot see why this code would fail.",
      "We can't see any obvious security issues in the source.",
    ]) {
      expect(societyMemberOutputConcern(output, 0), output).toBeUndefined();
    }
    // A real answer that mentions, further on, something it has no access to is still the work its part asked for.
    const hedged = `Reviewed the retry loop in model-retry.ts: it resends only replay-safe requests. ${"Each branch checks the dispatch state first. ".repeat(8)}I don't have access to production metrics, so the rate of resends is not measured here.`;
    expect(societyMemberOutputConcern(hedged, 0)).toBeUndefined();
    expect(societyMemberOutputConcern('{"findings":[]}', 3)).toBeUndefined();
    expect(
      societyMemberOutputConcern("I could not read the file b.ts: it does not exist.", 1),
    ).toBeUndefined();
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
