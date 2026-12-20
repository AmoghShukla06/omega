import { describe, expect, it } from "vitest";
import {
  chatInitiatorHeader,
  chatInitiatorLaunchRefusal,
  resolveChatInitiator,
} from "./run-initiator.js";

describe("chat initiator", () => {
  it("prefers an explicit initiator and supports an explicit kind", () => {
    expect(
      resolveChatInitiator(["--initiator", "automation:release-bot"], {
        OMEGA_INITIATOR: "human:ignored",
        GITHUB_ACTOR: "github-user",
      }),
    ).toEqual({ kind: "automation", id: "release-bot", source: "cli" });
  });

  it("uses the configured initiator before CI fallbacks", () => {
    expect(
      resolveChatInitiator([], {
        OMEGA_INITIATOR: "human:ada",
        GITHUB_TRIGGERING_ACTOR: "triggering-user",
        GITHUB_ACTOR: "github-user",
      }),
    ).toEqual({ kind: "human", id: "ada", source: "omega" });
  });

  it("records the triggering GitHub actor before the actor", () => {
    expect(
      resolveChatInitiator([], {
        GITHUB_TRIGGERING_ACTOR: "workflow-rerunner",
        GITHUB_ACTOR: "workflow-author",
      }),
    ).toEqual({ kind: "automation", id: "workflow-rerunner", source: "github-actions" });
  });

  it("does not invent an identity from CI=true alone", () => {
    expect(resolveChatInitiator([], { CI: "true" })).toBeUndefined();
  });

  it("refuses a missing explicit value and serializes a remote header", () => {
    expect(chatInitiatorLaunchRefusal(["--initiator", "--json"])).toContain(
      "needs a non-empty identity",
    );
    expect(
      chatInitiatorHeader({ kind: "automation", id: "release-bot", source: "github-actions" }),
    ).toBe('{"kind":"automation","id":"release-bot","source":"github-actions"}');
  });
});
