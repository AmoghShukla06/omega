// The answered card's echo masks a credential by the key or word it sits under, as well as by its shape: a value under
// password, api_key, apiKey, authorization, token or secret, and the text after those words in a typed answer.
import { describe, expect, it } from "vitest";
import type { StudioInterrupt, StudioInterruptResolution } from "@omega/studio-protocol/client";
import { decidedWords } from "./DecisionCard.js";

const interrupt = { kind: "tool", label: "refund", input: { ask: "Refund 40 USD?" }, tool: { toolName: "refund" } } as unknown as StudioInterrupt;
const answered = (answer: unknown): StudioInterruptResolution =>
  ({ decision: "answer", actor: "local", resolvedAt: "2026-11-24T14:02:00.000Z", answer, reason: null, receiptId: "r1" }) as unknown as StudioInterruptResolution;
const echo = (answer: unknown) => decidedWords(interrupt, answered(answer));

describe("the answered card's echo masks by key name", () => {
  it("ECHO-MASKS-SENSITIVE-KEYS masks the values of an object answer's sensitive keys and keeps the others readable", () => {
    const values = { password: "hunter2", api_key: "abc123", apiKey: "q9z8y7", authorization: "Basic dXNlcjpw", token: "t0k3n", secret: "s3cr3t",
      privateKey: "pk-fake-1", signing_key: "sig-fake-2" };
    for (const [key, value] of Object.entries(values)) {
      const words = echo({ [key]: value, plan: "pro" });
      expect(words, key).not.toContain(value);
      expect(words, key).toContain("[redacted]");
      expect(words, key).toContain(key);
      expect(words, key).toContain("pro");
    }
    const nested = echo({ db: { db_password: "pw-42x" }, seats: 3 });
    expect(nested).not.toContain("pw-42x");
    expect(nested).toContain("seats");
    expect(echo({ publicKey: "pub-fake-3", privateKeyId: "kid-4" })).toContain("pub-fake-3");
    expect(echo({ publicKey: "pub-fake-3", privateKeyId: "kid-4" })).toContain("kid-4");
  });

  it("ECHO-MASKS-AFTER-WORDS masks the text after those words in a typed answer", () => {
    const typed: Array<[string, string]> = [
      ["password: hunter2", "hunter2"], ["my api_key=abc123 thanks", "abc123"], ["apiKey q9z8y7", "q9z8y7"],
      ["Authorization: Basic dXNlcjpw", "dXNlcjpw"], ["the token is t0k3n", "t0k3n"], ["secret s3cr3t ok", "s3cr3t"]
    ];
    for (const [text, value] of typed) {
      const words = echo(text);
      expect(words, text).not.toContain(value);
      expect(words, text).toContain("[redacted]");
    }
    expect(echo("my api_key=abc123 thanks")).toContain("thanks");
  });

  it("ECHO-PLAIN-STAYS (guard) leaves an answer with no credential as typed", () => {
    expect(echo("yes, ship it")).toContain("“yes, ship it”");
    expect(echo({ plan: "pro", seats: 3 })).toContain(`“{"plan":"pro","seats":3}”`);
  });
});
