import { describe, expect, it } from "vitest";
import { containsSecretPattern } from "./index.js";

describe("containsSecretPattern", () => {
  it("matches the secret patterns the skill scan refuses", () => {
    for (const text of [
      "-----BEGIN RSA PRIVATE KEY-----",
      "key AKIAABCDEFGHIJKLMNOP here",
      "password = hunter2hunter2",
      "Authorization: Bearer abcdefghijklmnop",
      `digest ${"a1".repeat(32)}`,
      "A".repeat(61)
    ]) expect([text, containsSecretPattern(text)]).toEqual([text, true]);
  });

  it("does not match ordinary prompt text", () => {
    for (const text of ["Hello {{who}}, summarize the ticket.", "Reply in one short sentence.", "The password policy is in the handbook."]) {
      expect([text, containsSecretPattern(text)]).toEqual([text, false]);
    }
  });

  it("does not read the digits of a UUID as a card number, and still finds a card beside one", () => {
    const id = "trace_3b340882-6418-487f-9c0b-c1405779cab2";
    expect(containsSecretPattern(`See ${id} for the run.`)).toBe(false);
    expect(containsSecretPattern(`See ${id}, card 4111 1111 1111 1111.`)).toBe(true);
  });

  it("agrees with the skill scan, which refuses the same text", () => {
    expect(containsSecretPattern("secret: abcdefghijkl")).toBe(true);
    expect(containsSecretPattern("")).toBe(false);
  });
});
