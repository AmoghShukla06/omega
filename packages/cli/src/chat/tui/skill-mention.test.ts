import { describe, expect, it } from "vitest";
import { resolveSkillMention } from "./skill-mention.js";

describe("skill mention routing", () => {
  it("resolves a known @skill and preserves inline arguments", () => {
    expect(resolveSkillMention("@release-notes from the last release", ["release-notes"])).toEqual({
      name: "release-notes",
      args: "from the last release",
    });
  });

  it("leaves unknown and path-shaped mentions for ordinary prompt handling", () => {
    expect(resolveSkillMention("@unknown", ["release-notes"])).toBeUndefined();
    expect(resolveSkillMention("@docs/release-notes", ["release-notes"])).toBeUndefined();
  });
});
