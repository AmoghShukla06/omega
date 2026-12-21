import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DockerSandbox, LocalSandbox } from "./sandbox.js";

/**
 * secretEnv / inheritEnv values reach the container through the docker CLI's own environment: the `docker create`
 * arguments carry a bare `--env KEY` (argv is readable by every local user), and the CLI, which otherwise runs with a
 * scrubbed environment, is given exactly those values. Names that steer the CLI itself keep `KEY=value` on argv.
 */
async function createCallFor(policy: Record<string, unknown>): Promise<{ readonly args: string[]; readonly env: Readonly<Record<string, string>> }> {
  const root = await mkdtemp(path.join(tmpdir(), "omega-docker-env-"));
  const original = LocalSandbox.prototype.run;
  let captured: string[] | undefined;
  let capturedEnv: Readonly<Record<string, string>> = {};
  const unexpectedCalls: string[][] = [];
  LocalSandbox.prototype.run = async function (this: LocalSandbox, command) {
    const args = command.args ?? [];
    // The daemon's user mode is asked before every container start; an empty security list answers it.
    if (args[0] === "info") return { exitCode: 0, stdout: "[]", stderr: "", timedOut: false };
    if (captured === undefined && args[0] === "create") {
      captured = [...args];
      capturedEnv = { ...command.env };
      return { exitCode: 1, stdout: "", stderr: "stop", timedOut: false };
    }
    // A failed create is reconciled by inspecting the reserved name and confirming its absence.
    if (captured !== undefined && args[0] === "container" && args[1] === "inspect") {
      return { exitCode: 1, stdout: "", stderr: "No such container", timedOut: false };
    }
    if (captured !== undefined && args[0] === "container" && args[1] === "ls") {
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
    }
    unexpectedCalls.push([...args]);
    throw new Error("Unexpected Docker call in the create-arguments fixture");
  };
  try {
    // A trusted executable satisfies construction; the stub above prevents every real CLI invocation.
    const sandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root, network: "none", ...policy, dockerExecutable: process.execPath } as never);
    await sandbox.run({ command: "sh", args: ["-c", "true"] }).catch(() => undefined);
  } finally {
    LocalSandbox.prototype.run = original;
    await rm(root, { recursive: true, force: true });
  }
  expect(unexpectedCalls).toEqual([]);
  expect(captured).toBeDefined();
  return { args: captured!, env: capturedEnv };
}
function envPairs(args: string[]): string[] {
  return args.flatMap((a, i) => (a === "--env" ? [args[i + 1] ?? ""] : []));
}

describe("DockerSandbox host variables reach the container", () => {
  it("secretEnv names are passed with their values, and unset ones are skipped", async () => {
    process.env["OMEGA_DENV_SECRET"] = "s3cret-value";
    delete process.env["OMEGA_DENV_UNSET"];
    try {
      const call = await createCallFor({ inheritEnv: false, secretEnv: ["OMEGA_DENV_SECRET", "OMEGA_DENV_UNSET"] });
      const pairs = envPairs(call.args);
      expect(pairs).toContain("OMEGA_DENV_SECRET");
      expect(call.env).toEqual({ OMEGA_DENV_SECRET: "s3cret-value" });
      expect(call.args.some((arg) => arg.includes("s3cret-value"))).toBe(false);
      expect(pairs.some((p) => p.startsWith("OMEGA_DENV_UNSET"))).toBe(false);
    } finally { delete process.env["OMEGA_DENV_SECRET"]; }
  });
  it("inheritEnv:true passes host variables with values; an explicit env value wins; inheritEnv:false passes none", async () => {
    process.env["OMEGA_DENV_HOST"] = "host-value";
    process.env["OMEGA_DENV_BOTH"] = "from-host";
    try {
      const call = await createCallFor({ inheritEnv: true, env: { OMEGA_DENV_BOTH: "explicit" } });
      const on = envPairs(call.args);
      expect(on).toContain("OMEGA_DENV_HOST");
      expect(call.env["OMEGA_DENV_HOST"]).toBe("host-value");
      expect(call.args.some((arg) => arg.includes("host-value"))).toBe(false);
      expect(on).toContain("OMEGA_DENV_BOTH=explicit");
      expect(on).not.toContain("OMEGA_DENV_BOTH=from-host");
      const off = envPairs((await createCallFor({ inheritEnv: false })).args);
      expect(off.some((p) => p.startsWith("OMEGA_DENV_HOST"))).toBe(false);
    } finally { delete process.env["OMEGA_DENV_HOST"]; delete process.env["OMEGA_DENV_BOTH"]; }
  });
  it("keeps a name that steers the docker CLI as KEY=value on argv, out of the CLI's environment", async () => {
    process.env["DOCKER_OMEGA_DENV"] = "cli-setting";
    process.env["OMEGA_DENV_PLAIN"] = "plain-value";
    try {
      const call = await createCallFor({ inheritEnv: false, secretEnv: ["DOCKER_OMEGA_DENV", "OMEGA_DENV_PLAIN"] });
      expect(envPairs(call.args)).toEqual(expect.arrayContaining(["DOCKER_OMEGA_DENV=cli-setting", "OMEGA_DENV_PLAIN"]));
      expect(call.env).toEqual({ OMEGA_DENV_PLAIN: "plain-value" });
    } finally { delete process.env["DOCKER_OMEGA_DENV"]; delete process.env["OMEGA_DENV_PLAIN"]; }
  });
});
