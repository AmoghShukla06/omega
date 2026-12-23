import { describe, expect, it } from "vitest";
import { sharedSourceRead } from "./shared-edit.js";

describe("shared source reads", () => {
  it("does not call the first source read a collaboration conflict", () => {
    expect(sharedSourceRead(undefined, "sha256:new", undefined)).toBe("initial");
  });

  it("ignores a read of the same version", () => {
    expect(sharedSourceRead("sha256:current", "sha256:current", "sha256:current")).toBe("same");
  });

  it("refreshes a clean editor when another editor saves", () => {
    expect(sharedSourceRead("sha256:old", "sha256:new", undefined)).toBe("advanced");
  });

  it("keeps a draft and requires a reread when another editor saves", () => {
    expect(sharedSourceRead("sha256:old", "sha256:new", "sha256:old")).toBe("advanced-with-draft");
  });
});
