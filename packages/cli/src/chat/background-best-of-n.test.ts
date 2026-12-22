import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  backgroundVerificationPolicy,
  diffSizeFromStat,
  rankBackgroundBestOfCandidates,
  runBackgroundVerification,
} from "./background-best-of-n.js";
import { parseBackgroundCommand } from "./background-tasks.js";

const agents = [
  { id: "researcher", name: "Researcher", scope: "read-only" as const, instructions: "" },
  { id: "coder", name: "Coder", scope: "all" as const, instructions: "" },
];

describe("background best-of-N", () => {
  it("admits at most three coder attempts and strips the control flag from the task", () => {
    expect(parseBackgroundCommand("coder --tries 3 fix the parser", agents)).toMatchObject({
      ok: true,
      agent: agents[1],
      task: "fix the parser",
      tries: 3,
    });
    expect(parseBackgroundCommand("researcher --tries 2 inspect the parser", agents)).toEqual({
      ok: false,
      reason: "tries_requires_coder",
    });
    expect(parseBackgroundCommand("coder --tries 4 fix the parser", agents)).toEqual({
      ok: false,
      reason: "tries_must_be_between_1_and_3",
    });
  });

  it("takes a base ref and an attempt count together, in either order", () => {
    for (const line of [
      "coder --from release/2 --tries 2 fix the parser",
      "coder --tries=2 fix the parser --base-ref=release/2",
    ]) {
      expect(parseBackgroundCommand(line, agents)).toMatchObject({
        ok: true,
        agent: agents[1],
        task: "fix the parser",
        tries: 2,
        baseRef: "release/2",
      });
    }
  });
  it("ranks passing attempts before the smallest diff", () => {
    expect(diffSizeFromStat(" 3 files changed, 4 insertions(+), 2 deletions(-)\n")).toBe(6);
    const ranked = rankBackgroundBestOfCandidates([
      {
        id: "bg-2",
        attempt: 1,
        status: "done",
        verification: { command: "pnpm test", passed: true, exitCode: 0, durationMs: 1 },
        diffStat: "2 files changed, 20 insertions(+), 5 deletions(-)",
      },
      {
        id: "bg-3",
        attempt: 2,
        status: "done",
        verification: { command: "pnpm test", passed: false, exitCode: 1, durationMs: 1 },
        diffStat: "1 file changed, 1 insertion(+), 0 deletions(-)",
      },
      {
        id: "bg-4",
        attempt: 3,
        status: "done",
        verification: { command: "pnpm test", passed: true, exitCode: 0, durationMs: 1 },
        diffStat: "1 file changed, 2 insertions(+), 1 deletion(-)",
      },
    ]);
    expect(ranked.map((candidate) => candidate.id)).toEqual(["bg-4", "bg-2", "bg-3"]);
  });

  it("runs the verification command without the host's provider keys", async (context) => {
    const worktree = mkdtempSync(path.join(tmpdir(), "omega-best-of-verify-"));
    const previous = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = "sk-ant-visible-to-verify";
    try {
      const result = await runBackgroundVerification({
        command: "env; echo verified",
        cwd: worktree,
      });
      // A host that cannot make the sandbox or hold network "none" (for example Ubuntu with unprivileged user
      // namespaces restricted) fails the check closed, with the fix in its output, instead of running it with network.
      if (
        !result.passed &&
        /network 'none' cannot be enforced|Sandbox shell confinement is required but unavailable/u.test(
          result.output ?? "",
        )
      )
        context.skip();
      expect(result.passed).toBe(true);
      expect(result.output).toContain("verified");
      expect(result.output).not.toContain("sk-ant-visible-to-verify");
    } finally {
      if (previous === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = previous;
      rmSync(worktree, { recursive: true, force: true });
    }
  });
  it("verifies attempts only in a confined shell with no network, never falling back", () => {
    const previous = process.env.OMEGA_SHELL_CONFINEMENT;
    process.env.OMEGA_SHELL_CONFINEMENT = "off";
    try {
      const policy = backgroundVerificationPolicy(tmpdir());
      expect(policy.confineShell).toBe("required");
      expect(policy.network).toBe("none");
      expect(policy.egressAllowlist).toBeUndefined();
      expect(policy.inheritEnv).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.OMEGA_SHELL_CONFINEMENT;
      else process.env.OMEGA_SHELL_CONFINEMENT = previous;
    }
  });
});
