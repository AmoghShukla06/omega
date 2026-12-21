// The verified command runs through the harness's sandbox provider (cap:146): runGovernedCommand and
// ctx.verify hand their argv to the command oracle, which now executes it with provider.exec in the
// command's workspace - the provider's scrubbed environment, and the container for a container
// sandbox - instead of spawning it on the host with the host environment.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { defineHarness } from "./harness-os-sdk.js";
import { createLocalSandboxProvider, type SandboxExecInput, type SandboxProvider } from "./harness-os-sandbox.js";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
function scratchDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-verify-sandbox-"));
  dirs.push(dir);
  return dir;
}

const HOST_ONLY = "OMEGA_VERIFY_SANDBOX_HOST_ONLY";
afterEach(() => {
  delete process.env[HOST_ONLY];
});

/** A local provider that records every exec it runs. */
function recordingProvider(baseDir: string): { provider: SandboxProvider; execs: SandboxExecInput[] } {
  const inner = createLocalSandboxProvider({ baseDir });
  const execs: SandboxExecInput[] = [];
  const provider: SandboxProvider = Object.assign(Object.create(Object.getPrototypeOf(inner)), inner, {
    kind: inner.kind,
    createWorkspace: inner.createWorkspace.bind(inner),
    destroyWorkspace: inner.destroyWorkspace.bind(inner),
    collectArtifacts: inner.collectArtifacts.bind(inner),
    exec: (workspace: Parameters<SandboxProvider["exec"]>[0], input: SandboxExecInput) => {
      execs.push(input);
      return inner.exec(workspace, input);
    }
  });
  return { provider, execs };
}

// Exits 0 only when the host-only variable is NOT visible: true inside the provider's scrubbed env.
const NO_HOST_ENV = {
  command: process.execPath,
  args: ["-e", `process.exit(process.env.${HOST_ONLY} === undefined ? 0 : 1)`]
};

describe("verified commands run through the sandbox provider", () => {
  it("runGovernedCommand executes the command with provider.exec, not on the host", async () => {
    process.env[HOST_ONLY] = "host-secret-value";
    const root = scratchDir();
    const { provider, execs } = recordingProvider(path.join(root, "ws"));
    const harness = await defineHarness({ name: "verify-sandbox", rootDir: root, sandbox: provider }).start();
    try {
      const result = await harness.runGovernedCommand(NO_HOST_ENV);
      expect(result.receipt.status).toBe("passed");
      expect(result.decision.decision).toBe("promote");
      expect(execs.map((exec) => exec.command)).toEqual([process.execPath]);
      expect(result.receipt.subject.metadata?.["commandRoute"]).toEqual(expect.any(String));
    } finally {
      await harness.stop();
    }
  });

  it("ctx.verify executes the command with provider.exec in the process workspace", async () => {
    process.env[HOST_ONLY] = "host-secret-value";
    const root = scratchDir();
    const { provider, execs } = recordingProvider(path.join(root, "ws"));
    const harness = await defineHarness({ name: "verify-sandbox-agent", rootDir: root, sandbox: provider }).start();
    try {
      const run = await harness
        .defineAgentProcess({
          name: "checker",
          main: async (ctx) => {
            await ctx.verify({ ...NO_HOST_ENV });
          }
        })
        .start();
      expect(run.receipts.map((receipt) => receipt.status)).toEqual(["passed"]);
      expect(execs).toHaveLength(1);
    } finally {
      await harness.stop();
    }
  });

  it("a verify whose cwd escapes the workspace never passes", async () => {
    const root = scratchDir();
    const harness = await defineHarness({ name: "verify-sandbox-escape", rootDir: root, sandbox: "local" }).start();
    try {
      const result = await harness.runGovernedCommand({
        command: process.execPath,
        args: ["-e", "process.exit(0)"],
        cwd: ".."
      });
      expect(result.receipt.status).not.toBe("passed");
      expect(result.decision.decision).not.toBe("promote");
    } finally {
      await harness.stop();
    }
  });
});
