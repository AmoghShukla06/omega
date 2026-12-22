import { describe, expect, it } from "vitest";
import { createForbiddenNameTest } from "./forbidden-names.js";

describe("createForbiddenNameTest", () => {
  const forbidden = createForbiddenNameTest([".env", ".env.*", ".ssh"], false);
  it.each([
    ...[".env", ".ssh", ".env.local", ".env.production", ".env.development.local"],
    ...[".env.example.local", ".env.examples", ".env.d", ".env."],
  ])("covers %s", (name) => expect(forbidden(name)).toBe(true));
  it.each([
    ...[".env.example", ".env.sample", ".env.template", ".env.dist"],
    ...[".env.local.example", ".env.EXAMPLE", ".env.Production.Template"],
    ...[".envrc", ".environment", ".env-local", "x.env", "x.env.local", ".ssh.old", "env.local"],
  ])("does not cover %s", (name) => expect(forbidden(name)).toBe(false));

  it("compares without case only where the disk does", () => {
    expect(forbidden(".ENV.local")).toBe(false);
    const caseless = createForbiddenNameTest([".env", ".env.*"], true);
    expect([".ENV", ".Env.Local", ".ENV.Example"].map(caseless)).toEqual([true, true, false]);
  });

  it.each(["", ".", "..", ".*", "..*", "a/b", "a\\b", "*.pem", ".env*", ".env.*.*"])(
    "refuses the entry %j",
    (entry) =>
      expect(() => createForbiddenNameTest([entry])).toThrow("takes single file or folder names"),
  );
});
