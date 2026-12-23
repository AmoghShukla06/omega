import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mintServeToken, startAgentServer } from "@omega/agent-server";
import { type AgentSpec, ToolRegistry, assertAgentContractPolicy, assertAgentContractReady, assertAgentSpec, assertAgentWorkflow, createAgentContract } from "@omega/core";
import { describe, expect, it, vi } from "vitest";
import { OmegaCliUsageError } from "../cli-strict-flags.js";
import { codeWorkerMissingKeyEnvMessage } from "../code-worker-refusal-names.js";
import { claimRemoteRun } from "../omega-server-client.js";
import { buildScrubbedCrashReport } from "./crash-scrub.js";
import { isExpectedCliUserError, sanitizeCliSubcommand } from "./schema.js";

const SERVE_FIXTURE = fileURLToPath(new URL("../../../agent-server/fixtures/serve-fixture", import.meta.url));

const thrownBy = (run: () => void): Error => {
  try {
    run();
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected a refusal");
};
const invalidSpec = (spec: unknown = { id: "demo", name: "Demo" }): Error => thrownBy(() => assertAgentSpec(spec));
const blockedContract = (tool = "search_docs"): Error =>
  thrownBy(() =>
    assertAgentContractReady(
      createAgentContract({ id: "demo", name: "Demo", model: "echo", instructions: "Help.", tools: [tool] } as AgentSpec, {
        tools: new ToolRegistry(),
      }),
    ),
  );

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

  it("classifies omega serve's invalid A2A public origin refusal as a configuration error, not a crash", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-serve-origin-filter-"));
    try {
      const storePath = path.join(dir, "studio.sqlite");
      const token = mintServeToken();
      let flagError: unknown;
      try {
        await startAgentServer({
          projectPath: SERVE_FIXTURE,
          host: "127.0.0.1",
          port: 0,
          token,
          storePath,
          publicOrigin: "http://agent.example",
          suppressRelativeA2aWarning: true,
        });
      } catch (error) {
        flagError = error;
      }
      expect(flagError).toBeInstanceOf(Error);
      expect((flagError as Error).message).toContain("A2A public origin must be an absolute HTTPS origin");
      expect(isExpectedCliUserError(flagError)).toBe(true);
      // A runtime bug that happens to carry the same text is still a crash.
      expect(isExpectedCliUserError(new TypeError((flagError as Error).message))).toBe(false);

      let envError: unknown;
      try {
        await startAgentServer({
          projectPath: SERVE_FIXTURE,
          host: "127.0.0.1",
          port: 0,
          token,
          storePath,
          env: { ...process.env, OMEGA_SERVE_PUBLIC_ORIGIN: "https://agent.example/path" },
          suppressRelativeA2aWarning: true,
        });
      } catch (error) {
        envError = error;
      }
      expect(envError).toBeInstanceOf(Error);
      expect(isExpectedCliUserError(envError)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  describe("core's refusal of an agent spec", () => {
    it("is an expected user error in a command that takes the user's spec", () => {
      expect(invalidSpec().message).toMatch(/^Invalid AgentSpec:\n/u);
      expect(blockedContract().message).toMatch(/^Agent contract blocked:\n/u);
      for (const command of ["run", "contract", "eval", "simulate", "optimize", "release"]) {
        expect(isExpectedCliUserError(invalidSpec(), command)).toBe(true);
        expect(isExpectedCliUserError(blockedContract(), command)).toBe(true);
      }
    });

    it("is a crash in a command whose agent Omega builds", () => {
      for (const command of ["bench", "chat", "code-worker", "society", "worker", "unlisted", undefined]) {
        expect(isExpectedCliUserError(invalidSpec(), command)).toBe(false);
        for (const tool of ["search_docs", "network_probe", "cancel_order", "wait_timeout"]) {
          expect(isExpectedCliUserError(blockedContract(tool), command)).toBe(false);
        }
      }
    });

    it("is a crash when the same text is on a runtime bug, a wrapper or another failure", () => {
      const { message } = blockedContract();
      class WrappedError extends Error {
        override readonly name = "WrappedError";
      }
      expect(isExpectedCliUserError(new TypeError(message), "run")).toBe(false);
      expect(isExpectedCliUserError(new WrappedError(message), "run")).toBe(false);
      expect(isExpectedCliUserError(new Error(`Worker died: ${message}`), "run")).toBe(false);
      const withCode = Object.assign(new Error(message), { code: "EIO" });
      expect(isExpectedCliUserError(withCode, "run")).toBe(false);
      const withCause = new Error(message, { cause: new TypeError("x is not a function") });
      expect(isExpectedCliUserError(withCause, "run")).toBe(false);
    });

    it("is reported as its heading and frames, without the reasons", () => {
      const refusals: ReadonlyArray<readonly [Error, string]> = [
        [invalidSpec({ id: "demo", name: "Demo", acmeKey: 1 }), "Invalid AgentSpec"],
        [blockedContract("acme_tool"), "Agent contract blocked"],
        [thrownBy(() => assertAgentWorkflow({ id: "demo", acmeKey: 1 })), "Invalid AgentWorkflow"],
        [
          thrownBy(() =>
            assertAgentContractPolicy({
              status: "failed",
              policyId: "acme\nreview",
              effectiveIssues: [{ severity: "error", code: "policy.x", path: "$.tools", message: "acme" }],
            } as never),
          ),
          "Agent contract policy",
        ],
      ];
      for (const [error, heading] of refusals) {
        expect(error.message.startsWith(heading)).toBe(true);
        for (const reported of [error, new Error(`Worker died: ${error.message}`), new TypeError(error.message)]) {
          const report = buildScrubbedCrashReport(reported);
          const prefix = reported.message.slice(0, reported.message.indexOf(heading));
          expect(report.errorMessage).toBe(`${prefix}${heading}`);
          expect(report.stackTrace.startsWith(`${reported.name}: ${prefix}${heading}\n    at `)).toBe(true);
          expect(JSON.stringify(report)).not.toMatch(/acme|\$\./iu);
        }
      }
    });

    it("leaves the reasons out of a stack that no longer matches the message", () => {
      const error = invalidSpec({ id: "demo", name: "Demo", "acme\n    at acme (acme.js:1:2)": 1 });
      expect(JSON.stringify(buildScrubbedCrashReport(error))).not.toContain("acme");
      error.message = "Invalid AgentSpec:\n$: changed";
      const report = buildScrubbedCrashReport(error);
      expect(report.stackTrace).toBe("Error: Invalid AgentSpec");
      expect(report.errorMessage).toBe("Invalid AgentSpec");
    });
  });

  it("keeps an invalid agent spec in a server's run record as a crash that names the server", async () => {
    const agent = {
      id: "demo",
      name: "Demo",
      model: "echo",
      instructions: "Help.",
      sandbox: { mode: "local", network: 1, timeoutMs: "x" },
    };
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ record: { id: "run_demo", agent } })));
    try {
      const error = await claimRemoteRun("http://127.0.0.1:8787", { headers: {} } as never, {}).then(
        () => undefined,
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toMatch(
        /^Omega server returned a run record with an invalid agent spec: Invalid AgentSpec:\n/u,
      );
      for (const command of ["worker", "run", undefined]) expect(isExpectedCliUserError(error, command)).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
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
