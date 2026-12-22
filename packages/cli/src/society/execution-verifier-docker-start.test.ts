/**
 * A block Docker never started did not fail: the image, its pull or the program in it was missing. The docker sandbox
 * here is a fake that reports a container the way core's does (its spawn observer), so no Docker is needed.
 */
import { describe, expect, it } from "vitest";
import {
  classifyVerdict,
  createExecutionVerifier,
  type VerifierSandbox,
} from "./execution-verifier.js";

const PULL_DENIED =
  "Unable to find image 'nope:1' locally\nError response from daemon: pull access denied for nope";
const NO_PYTHON =
  'Error response from daemon: failed to create task for container: OCI runtime create failed: exec: "python3": executable file not found in $PATH';

function dockerSandbox(
  result: { exitCode: number; stderr?: string; timedOut?: boolean },
  created: boolean,
): VerifierSandbox {
  return {
    mode: "docker",
    async run(command) {
      const observer = (command as { [key: symbol]: unknown })[
        Symbol.for("omega.sandbox.spawn-observer")
      ];
      if (created)
        (observer as (spawn: { containerId: string }) => void)({ containerId: "c".repeat(64) });
      return result;
    },
    async inspectCommand() {
      return { unresolved: [] };
    },
  };
}

const verdictOf = (sandbox: VerifierSandbox, lang: "python" | "bash") =>
  createExecutionVerifier(sandbox, { env: {} })({
    goal: "g",
    artifact: `\`\`\`${lang}\nexit\n\`\`\``,
    nodeId: "n",
    depthRemaining: 0,
  });

describe.each(["python", "bash"] as const)("a %s block in the docker sandbox", (lang) => {
  it.each([
    ["the image cannot be pulled", { exitCode: 125, stderr: PULL_DENIED }, false],
    ["the image has no such program", { exitCode: 127, stderr: NO_PYTHON }, true],
    [
      "the pull took too long",
      {
        exitCode: 124,
        stderr: "Docker command timed out before container start completed.",
        timedOut: true,
      },
      false,
    ],
  ])("is not run when %s", async (_why, result, created) => {
    const verdict = await verdictOf(dockerSandbox(result, created), lang);
    expect(verdict).toMatchObject({ ok: false, verified: false });
    expect(verdict.reason).toContain(
      `${lang} block could not be started in the docker sandbox — unverified (not run): `,
    );
    expect(classifyVerdict(verdict)).toBe("unverifiable");
  });

  it.each([PULL_DENIED, "Error response from daemon: permission denied"])(
    "control: a block that ran and failed is a failure, whatever it printed",
    async (stderr) => {
      const verdict = await verdictOf(dockerSandbox({ exitCode: 1, stderr }, true), lang);
      expect(verdict.ok).toBe(false);
      expect(verdict.verified).toBeUndefined();
      expect(classifyVerdict(verdict)).toBe("failed");
    },
  );
});
