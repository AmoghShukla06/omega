import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DockerSandbox, LocalSandbox } from "./sandbox.js";

/**
 * secretEnv / inheritEnv values reach the container through the docker CLI's own environment: the `docker create`
 * arguments carry a bare `--env KEY` (argv is readable by every local user), and the CLI, which otherwise runs with a
 * scrubbed environment, is given exactly those values. Names that steer the CLI itself go in an `--env-file` that exists
 * only for the call; no value is ever on argv.
 */
interface EnvFile { readonly path: string; readonly text: string; readonly mode: number; readonly directoryMode: number }
async function createCallFor(policy: Record<string, unknown>): Promise<{ readonly args: string[]; readonly env: Readonly<Record<string, string>>; readonly envFile?: EnvFile; readonly failure?: unknown }> {
  const root = await mkdtemp(path.join(tmpdir(), "omega-docker-env-"));
  const original = LocalSandbox.prototype.run;
  let captured: string[] | undefined;
  let capturedEnv: Readonly<Record<string, string>> = {};
  let envFile: EnvFile | undefined;
  let failure: unknown;
  const unexpectedCalls: string[][] = [];
  LocalSandbox.prototype.run = async function (this: LocalSandbox, command) {
    const args = command.args ?? [];
    // The daemon's user mode is asked before every container start; an empty security list answers it.
    if (args[0] === "info") return { exitCode: 0, stdout: "[]", stderr: "", timedOut: false };
    if (captured === undefined && args[0] === "create") {
      captured = [...args];
      capturedEnv = { ...command.env };
      const file = args[args.indexOf("--env-file") + 1];
      if (args.includes("--env-file") && file !== undefined) {
        envFile = { path: file, text: await readFile(file, "utf8"), mode: (await stat(file)).mode & 0o777, directoryMode: (await stat(path.dirname(file))).mode & 0o777 };
      }
      return { exitCode: 1, stdout: "", stderr: "stop", timedOut: false };
    }
    // A failed create is reconciled by inspecting the reserved name and confirming its absence.
    if (args[0] === "container" && args[1] === "inspect") {
      return { exitCode: 1, stdout: "", stderr: "No such container", timedOut: false };
    }
    if (args[0] === "container" && args[1] === "ls") {
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
    }
    unexpectedCalls.push([...args]);
    throw new Error("Unexpected Docker call in the create-arguments fixture");
  };
  try {
    // A trusted executable satisfies construction; the stub above prevents every real CLI invocation.
    const sandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root, network: "none", ...policy, dockerExecutable: process.execPath } as never);
    await sandbox.run({ command: "sh", args: ["-c", "true"] }).catch((error: unknown) => { failure = error; });
  } finally {
    LocalSandbox.prototype.run = original;
    await rm(root, { recursive: true, force: true });
  }
  expect(unexpectedCalls).toEqual([]);
  if (captured === undefined) return { args: [], env: {}, failure };
  return { args: captured, env: capturedEnv, ...(envFile !== undefined ? { envFile } : {}) };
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
  it("puts no host value on argv: a name that steers the docker CLI goes in a private env file removed after the call", async () => {
    const values: Record<string, string> = {
      DOCKER_PASSWORD: "docker-pass-value",
      HTTPS_PROXY: "http://proxy-user:proxy-pass@proxy.invalid:3128",
      GODEBUG: "omega-denv-godebug=1",
      GOOGLE_API_KEY: "google-api-value",
      GOOGLE_APPLICATION_CREDENTIALS: "/var/run/creds-value.json",
      OMEGA_DENV_PLAIN: "plain-value",
    };
    const saved = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
    Object.assign(process.env, values);
    try {
      const call = await createCallFor({ inheritEnv: false, secretEnv: Object.keys(values) });
      for (const value of Object.values(values)) expect(call.args.some((arg) => arg.includes(value))).toBe(false);
      expect(envPairs(call.args)).toEqual(["HOME=/tmp", "GOOGLE_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS", "OMEGA_DENV_PLAIN"]);
      expect(call.env).toEqual({ GOOGLE_API_KEY: "google-api-value", GOOGLE_APPLICATION_CREDENTIALS: "/var/run/creds-value.json", OMEGA_DENV_PLAIN: "plain-value" });
      expect(call.envFile?.text).toBe(`DOCKER_PASSWORD=docker-pass-value\nGODEBUG=omega-denv-godebug=1\nHTTPS_PROXY=${values["HTTPS_PROXY"]}\n`);
      expect(call.envFile?.mode).toBe(0o600);
      expect(call.envFile?.directoryMode).toBe(0o700);
      await expect(stat(path.dirname(call.envFile!.path))).rejects.toThrow();
    } finally {
      for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  it("keeps the names that steer the Podman CLI out of its environment too", async () => {
    const values: Record<string, string> = {
      CONTAINERS_CONF: "/omega-denv/containers.conf",
      CONTAINER_HOST: "ssh://omega-denv.invalid/podman.sock",
      REGISTRY_AUTH_FILE: "/omega-denv/auth.json",
      XDG_RUNTIME_DIR: "/omega-denv/runtime",
    };
    const saved = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
    Object.assign(process.env, values);
    try {
      const call = await createCallFor({ inheritEnv: false, secretEnv: Object.keys(values) });
      expect(call.env).toEqual({});
      expect(call.envFile?.text).toBe(Object.entries(values).map(([key, value]) => `${key}=${value}\n`).join(""));
    } finally {
      for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  it("refuses a steering value with a line break, which an env file cannot carry, before any container is created", async () => {
    process.env["DOCKER_OMEGA_DENV"] = "first line\nsecond line";
    try {
      const call = await createCallFor({ inheritEnv: false, secretEnv: ["DOCKER_OMEGA_DENV"] });
      expect(call.args).toEqual([]);
      expect(String(call.failure)).toContain("Host variable DOCKER_OMEGA_DENV holds a line break");
      expect(String(call.failure)).not.toContain("second line");
    } finally { delete process.env["DOCKER_OMEGA_DENV"]; }
  });
  it("leaves out an inherited env-file value with a line break (an exported bash function) and still creates the container", async () => {
    process.env["BASH_FUNC_omega_denv%%"] = "() {  true\n}";
    try {
      const call = await createCallFor({ inheritEnv: true });
      expect(call.failure).toBeUndefined();
      expect(call.args.some((arg) => arg.includes("BASH_FUNC_omega_denv"))).toBe(false);
      expect(call.envFile?.text ?? "").not.toContain("BASH_FUNC_omega_denv");
      expect(Object.keys(call.env)).not.toContain("BASH_FUNC_omega_denv%%");
    } finally { delete process.env["BASH_FUNC_omega_denv%%"]; }
  });
  it("keeps the host HOME the container got before: no --env HOME=/tmp beside the env file", async () => {
    const call = await createCallFor({ inheritEnv: false, secretEnv: ["HOME"] });
    expect(envPairs(call.args).some((pair) => pair.startsWith("HOME"))).toBe(false);
    expect(call.envFile?.text).toBe(`HOME=${process.env["HOME"]}\n`);
  });
});
