import { describe, expect, it } from "vitest";
import { OmegaCliUsageError } from "../cli-strict-flags.js";
import { codeWorkerMissingKeyEnvMessage } from "../code-worker-refusal-names.js";
import { isExpectedCliUserError, sanitizeCliSubcommand } from "./schema.js";

describe("isExpectedCliUserError", () => {
  it("classifies unknown commands and usage errors as expected user errors", () => {
    expect(isExpectedCliUserError(new Error("Unknown command: foobar"))).toBe(true);
    expect(
      isExpectedCliUserError(
        new Error(
          "Unknown command: valdate. Did you mean omega validate? Run omega --help for the common commands.",
        ),
      ),
    ).toBe(true);
    expect(
      isExpectedCliUserError(
        new Error(
          "Unknown workers command: bogus. Try: omega workers recovery-plan --sessions .omega/delegated-work.json",
        ),
      ),
    ).toBe(true);
    expect(
      isExpectedCliUserError(
        new Error("Usage: omega eval --spec omega.agent.json --suite omega.eval.json"),
      ),
    ).toBe(true);
    expect(isExpectedCliUserError(new OmegaCliUsageError("bad flag"))).toBe(true);
  });

  it("classifies code-worker's missing provider key refusal as an expected user error, not a crash", () => {
    expect(isExpectedCliUserError(new Error(codeWorkerMissingKeyEnvMessage("OPENAI_API_KEY")))).toBe(true);
    expect(isExpectedCliUserError(new Error(codeWorkerMissingKeyEnvMessage("ANTHROPIC_API_KEY")))).toBe(true);
    // A variable name that is not shown keeps the same refusal shape.
    expect(isExpectedCliUserError(new Error(codeWorkerMissingKeyEnvMessage("not-a-shown-name")))).toBe(true);
    // A runtime bug that happens to carry the same text is still a crash.
    expect(isExpectedCliUserError(new TypeError(codeWorkerMissingKeyEnvMessage("OPENAI_API_KEY")))).toBe(false);
  });

  it("classifies missing required CLI flags and missing/invalid spec files as expected user errors", () => {
    expect(
      isExpectedCliUserError(
        new Error(
          "workers apply-recovery requires --mailbox-store <file> (the durable agent-mailbox ledger).",
        ),
      ),
    ).toBe(true);
    expect(
      isExpectedCliUserError(
        new Error(
          "omega run: cannot read the agent spec omega.agent.json: no such file. Pass --spec <file> (default omega.agent.json).",
        ),
      ),
    ).toBe(true);
    expect(
      isExpectedCliUserError(
        new Error("omega run: the agent spec bad.json is not valid JSON: invalid JSON syntax"),
      ),
    ).toBe(true);
    expect(isExpectedCliUserError(new Error("spec file not found: ./missing.json"))).toBe(true);
  });

  it("classifies filesystem errno and operational provider/network errors as expected", () => {
    const enoent = Object.assign(new Error("ENOENT: no such file or directory"), {
      code: "ENOENT",
    });
    const econnrefused = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:8787"), {
      code: "ECONNREFUSED",
    });
    const rateLimit = Object.assign(new Error("Too many requests"), { status: 429 });
    const authErr = Object.assign(new Error("Invalid API key"), { status: 401 });

    expect(isExpectedCliUserError(enoent)).toBe(true);
    expect(isExpectedCliUserError(econnrefused)).toBe(true);
    expect(isExpectedCliUserError(rateLimit)).toBe(true);
    expect(isExpectedCliUserError(authErr)).toBe(true);
  });

  it("keeps real runtime programming errors classified as cli_crash", () => {
    expect(
      isExpectedCliUserError(new TypeError("Cannot read properties of undefined (reading 'id')")),
    ).toBe(false);
    expect(isExpectedCliUserError(new TypeError("requires --mailbox-store"))).toBe(false);
    expect(isExpectedCliUserError(new ReferenceError("x is not defined"))).toBe(false);
    expect(isExpectedCliUserError(new RangeError("Maximum call stack size exceeded"))).toBe(false);
    expect(isExpectedCliUserError(new Error("Unexpected internal invariant violation"))).toBe(
      false,
    );
  });
});

describe("sanitizeCliSubcommand", () => {
  it("recognizes valid CLI subcommands instead of reporting unknown", () => {
    for (const cmd of [
      "run",
      "workers",
      "worker",
      "orchestrate",
      "audit",
      "threads",
      "datasets",
      "release",
      "profiles",
      "validate",
      "simulate",
      "optimize",
      "delegated-work",
    ]) {
      expect(sanitizeCliSubcommand(cmd)).toBe(cmd);
    }
    expect(sanitizeCliSubcommand("totally-nonexistent-cmd")).toBe("unknown");
  });
});
