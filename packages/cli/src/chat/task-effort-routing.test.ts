import { describe, expect, it } from "vitest";
import { classifyChatTaskEffort } from "./task-effort-routing.js";

describe("classifyChatTaskEffort", () => {
  it("takes a short, one-file edit through the cheap direct path", () => {
    expect(classifyChatTaskEffort("Fix the typo in packages/cli/src/chat/foo.ts")).toEqual({
      tier: "quick",
      planning: "direct",
      reasoningEffort: "low",
      maxAutomaticAuditCalls: 1,
      reason: "short, scoped request",
    });
  });

  it("recognizes a path-scoped edit even without extra location words", () => {
    expect(classifyChatTaskEffort("Update packages/cli/src/chat/foo.ts")).toMatchObject({
      tier: "quick",
      planning: "direct",
      reasoningEffort: "low",
      maxAutomaticAuditCalls: 1,
    });
  });

  it("keeps multi-area and research requests on the normal deep path", () => {
    expect(
      classifyChatTaskEffort(
        "Review the auth flow, compare providers, then update packages/cli/src/a.ts and packages/core/src/b.ts",
      ),
    ).toMatchObject({
      tier: "deep",
      planning: "normal",
      maxAutomaticAuditCalls: 2,
    });
  });

  it("does not override an explicit effort choice", () => {
    expect(
      classifyChatTaskEffort("Fix packages/cli/src/chat/foo.ts", { explicitEffort: true }),
    ).toMatchObject({
      tier: "manual",
      planning: "normal",
      maxAutomaticAuditCalls: 2,
    });
    expect(
      classifyChatTaskEffort("Use a task tree to fix packages/cli/src/chat/foo.ts", {
        explicitOrchestration: true,
      }),
    ).toMatchObject({
      tier: "deep",
      planning: "normal",
      maxAutomaticAuditCalls: 2,
    });
  });

  it("fails safe for an unscoped short prompt", () => {
    expect(classifyChatTaskEffort("make it better")).toMatchObject({
      tier: "standard",
      planning: "normal",
      maxAutomaticAuditCalls: 2,
    });
  });
});
