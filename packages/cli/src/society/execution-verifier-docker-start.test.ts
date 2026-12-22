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

/** What Docker prints for a container made with `--init`, as core makes every one (seen on Docker 27.5.1). */
const tini = (program: string, why = "No such file or directory") =>
  `[FATAL tini (7)] exec ${program} failed: ${why}\n`;
const PROGRAM = { python: "python3", bash: "sh" } as const;

function dockerSandbox(
  result: { exitCode: number; stdout?: string; stderr?: string; timedOut?: boolean },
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
    ["the image has no such program", { exitCode: 127, stderr: tini(PROGRAM[lang]) }, true],
    [
      "the image's program may not be run",
      { exitCode: 126, stderr: tini(PROGRAM[lang], "Permission denied") },
      true,
    ],
    ["the daemon could not start the program", { exitCode: 127, stderr: NO_PYTHON }, true],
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

  it.each([
    { exitCode: 1, stderr: PULL_DENIED },
    { exitCode: 1, stderr: "Error response from daemon: permission denied" },
    { exitCode: 1, stderr: tini(PROGRAM[lang]) },
    { exitCode: 127, stderr: tini("ffmpeg") },
    { exitCode: 127, stderr: `starting\n${tini(PROGRAM[lang])}` },
    { exitCode: 127, stdout: "2\n", stderr: tini(PROGRAM[lang]) },
    { exitCode: 127, stderr: "sh: nosuch: not found" },
  ])(
    "control: a block that ran and failed is a failure, whatever it printed: %j",
    async (result) => {
      const verdict = await verdictOf(dockerSandbox(result, true), lang);
      expect(verdict.ok).toBe(false);
      expect(verdict.verified).toBeUndefined();
      expect(classifyVerdict(verdict)).toBe("failed");
    },
  );
});
